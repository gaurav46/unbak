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
import { useQueries, useQueryClient } from '@tanstack/react-query';
import {
  ArrowRight,
  Cloud,
  Database,
  GitBranch,
  HardDrive,
  Layers,
  LoaderCircle,
  Server,
  Sparkles,
  Trash,
  TriangleExclamationPoint,
  X,
} from 'lucide-react';
import { ApiClientError, apiCall, errorMessage } from '../api/client';
import {
  CONNECTIONS_HYDRATION_STALE_TIME_MS,
  useCancelDiscovery,
  useConnections,
  useConnectionsOverview,
  useCreateConnection,
  useCreateSink,
  useCredentialKeys,
  useDeleteConnection,
  useDeleteSampleDataset,
  useDeleteSink,
  useDiscoveryJobs,
  useKeys,
  usePipelines,
  usePolicies,
  useSeedSampleDataset,
  useSinks,
  useSnapshots,
  useTestConnection,
  useTestConnectionById,
  useTestSink,
  useTestSinkById,
  useTriggerDiscovery,
  useUpdateConnection,
  useUpdateSink,
} from '../api/hooks';
import type { Connection, DiscoveryJob, SecretRef } from '../api/types';
import { useLiveClock } from '../lib/useLiveClock';
import type { ScreenId } from '../components/AppShell';
import { usePickerQueryStatus } from '../components/PickerQueryState';
import { ConnectorResourceSection } from '../components/ConnectorResourceSection';
import { DialogErrorBoundary } from '../components/DialogErrorBoundary';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { LazyModalLoadingFallback } from '../components/LazyModalLoadingFallback';
import { WorkerOfflineBanner } from '../components/WorkerFleetStatus';
import { AsyncSection } from '../components/AsyncSection';
import {
  DiscoveryStatusStrip,
  isDiscoveryPendingTimedOut,
} from '../components/DiscoveryStatusStrip';
import { EmptyState } from '../components/EmptyState';
import { LiveStatusRegion, LoadingStatus } from '../components/LiveStatusRegion';
import { PermissionNotice } from '../components/PermissionNotice';
import { ActionButton, OutlinedButton, Heading } from '../components/FormControls';
import { PermissionGateNotice } from '../components/PermissionGateNotice';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import type { SnapshotSelection } from '../components/SnapshotPicker';
import { StageHandoffBar } from '../components/StageHandoffBar';
import { SampleBadge } from '../components/StatusBadge';
import { useConnectorResourceCrud } from '../components/useConnectorResourceCrud';
import { useSession } from '../context/SessionContext';
import { inferDefaultConnectionCredentialFormat } from '../lib/connectionCredentialFormat';
import {
  CONNECTION_FIELD_ID_SUFFIX,
  SINK_FIELD_ID_SUFFIX,
  connectionToForm,
  creatableConnectorSecretPurposes,
  emptyConnectionForm,
  emptySinkForm,
  sinkToForm,
  validateAndBuildConnectionPayload,
  validateAndBuildSinkPayload,
  type ConnectionFormState,
  type SinkFormState,
} from '../lib/connectorFormState';
import { resolveConnectorGuideKind, type GuideSectionId } from '../lib/connectorSetupGuideState';
import type { RegisterDirtyGuard, RequestNavigation } from '../lib/dirtyGuard';
import { formatShortHash } from '../lib/format';
import { resolveStageSelectHandler, useGovernanceStageReadiness } from '../lib/governanceStages';
import { lazyWithRetry, type ResettableLazyHandle } from '../lib/lazyWithRetry';
import { restoreFocusOrFallback, useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { useFocusHandoff } from '../lib/useFocusHandoff';
import {
  computeNextSetupStep,
  dismissOnboarding,
  isOnboardingDismissed,
  type NextSetupAction,
} from '../lib/onboarding';
import { formatRbacRequirement } from '../lib/rbacGuidance';
import type { AppRoute } from '../lib/router';
import { buildDefaultScreenAction } from '../lib/screenAccess';

const ConnectionStructuredFields = lazyWithRetry(
  () =>
    import('../components/ConnectorFormFields').then((m) => ({
      default: m.ConnectionStructuredFields,
    })),
  { id: 'connection-structured-fields' },
);

const SinkStructuredFields = lazyWithRetry(
  () =>
    import('../components/ConnectorFormFields').then((m) => ({
      default: m.SinkStructuredFields,
    })),
  { id: 'sink-structured-fields' },
);

const ConnectorSetupGuidePanel = lazyWithRetry(
  () =>
    import('../components/ConnectorSetupGuidePanel').then((m) => ({
      default: m.ConnectorSetupGuidePanel,
    })),
  { id: 'connector-setup-guide-panel' },
);

const RemoveSampleDatasetDialog = lazyWithRetry(
  () =>
    import('../components/RemoveSampleDatasetDialog').then((m) => ({
      default: m.RemoveSampleDatasetDialog,
    })),
  { id: 'remove-sample-dataset-dialog' },
);

const DeleteResourceDialog = lazyWithRetry(
  () =>
    import('../components/DeleteResourceDialog').then((m) => ({
      default: m.DeleteResourceDialog,
    })),
  { id: 'delete-resource-dialog' },
);

const CreateSecretDialog = lazyWithRetry(
  () =>
    import('../components/CreateSecretDialog').then((m) => ({
      default: m.CreateSecretDialog,
    })),
  { id: 'create-secret-dialog' },
);

function LazyInlineSection({
  loader,
  title,
  loadingLabel,
  headingLevel = 'h3',
  children,
}: {
  loader: ResettableLazyHandle;
  title: string;
  loadingLabel: string;
  headingLevel?: 'h3' | 'h4';
  children: ReactNode;
}) {
  useEffect(() => {
    return () => {
      loader.resetIfFailed();
    };
  }, [loader]);

  return (
    <ErrorBoundary
      inline
      headingLevel={headingLevel}
      title={title}
      chunkDescription="This section could not be loaded after a brief network interruption. Your current screen and unsaved changes are still intact."
      description="Something went wrong while displaying this section. Your current screen and unsaved changes are still intact."
      onReset={() => {
        loader.reset();
      }}
    >
      <Suspense
        fallback={
          <LoadingStatus className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-3 text-xs font-medium text-slate-600">
            <LoaderCircle className="h-3.5 w-3.5 animate-spin text-indigo-600" aria-hidden="true" />
            <span>{loadingLabel}</span>
          </LoadingStatus>
        }
      >
        {children}
      </Suspense>
    </ErrorBoundary>
  );
}

type RemoveSampleErrorState =
  | { readonly kind: 'none' }
  | { readonly kind: 'cascade-conflict' }
  | { readonly kind: 'message'; readonly message: string };

const MAX_IMPACT_DEPENDENCY_NAMES = 3;

function formatCappedDependencyNames(names: readonly string[]): string {
  if (names.length <= MAX_IMPACT_DEPENDENCY_NAMES) {
    return names.join(', ');
  }
  const visible = names.slice(0, MAX_IMPACT_DEPENDENCY_NAMES).join(', ');
  const remaining = names.length - MAX_IMPACT_DEPENDENCY_NAMES;
  return `${visible}, +${remaining} more`;
}

function isCascadeConflictError(err: unknown, usedCascade: boolean): boolean {
  if (err instanceof ApiClientError && err.status === 409 && !usedCascade) {
    return true;
  }
  return errorMessage(err, '').toLowerCase().includes('cascade=true');
}

interface ConnectionsSnapshotsScreenProps {
  selectedConnectionId?: string | null;
  selectedSinkId?: string | null;
  onSelectConnection?: (connectionId: string | null) => void;
  onSelectSink?: (sinkId: string | null) => void;
  onInspectSnapshot: (selection: SnapshotSelection) => void;
  onSelectScreen?: (screen: ScreenId) => void;
  onNavigate?: (route: AppRoute) => boolean;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onRequestNavigation?: RequestNavigation;
}

export function ConnectionsSnapshotsScreen({
  selectedConnectionId = null,
  selectedSinkId = null,
  onSelectConnection,
  onSelectSink,
  onInspectSnapshot,
  onSelectScreen,
  onNavigate,
  onRegisterDirtyGuard,
  onRequestNavigation,
}: ConnectionsSnapshotsScreenProps) {
  const { user, hasPermission } = useSession();
  // Mirrors the server's granular RBAC for /connections, /sinks, /keys, and /connections/credential-keys.
  const canRegister = hasPermission('connections:manage');
  const canReadKeys = hasPermission('keys:read');
  const canReadCredentialKeys = canRegister || canReadKeys;
  const canManageKeys = hasPermission('keys:manage');
  const canReadCatalog = hasPermission('catalog:read');
  const canReviewClassifications = hasPermission('classifications:review');
  const canAuthorPolicies = hasPermission('policies:author');
  const canApprovePolicies = hasPermission('policies:approve');
  const canManageUsers = hasPermission('users:manage');
  const canManagePipelines = hasPermission('pipelines:manage');

  const overviewQuery = useConnectionsOverview({ enabled: canReadCatalog });
  const overviewHydrated = canReadCatalog && overviewQuery.isSuccess && !overviewQuery.isFetching;
  const connectionsQuery = useConnections({
    enabled: overviewHydrated,
  });
  const sinksQuery = useSinks({ enabled: canReadCatalog });
  const policiesQuery = usePolicies(canReadCatalog);
  const pipelinesQuery = usePipelines(canReadCatalog);
  const keysQuery = useKeys(canReadCatalog && canReadKeys);
  const credentialKeysQuery = useCredentialKeys(canReadCatalog && canRegister && !canReadKeys);
  const activeKeysQuery = canReadKeys ? keysQuery : credentialKeysQuery;
  const keysQueryStatus = usePickerQueryStatus(activeKeysQuery);
  const connectorKeys = useMemo(
    () => (canReadKeys ? (keysQuery.data ?? []) : (credentialKeysQuery.data ?? [])),
    [canReadKeys, keysQuery.data, credentialKeysQuery.data],
  );

  const createConnection = useCreateConnection();
  const updateConnection = useUpdateConnection();
  const deleteConnection = useDeleteConnection();
  const testConnection = useTestConnection();
  const testConnectionById = useTestConnectionById();

  const createSink = useCreateSink();
  const updateSink = useUpdateSink();
  const deleteSink = useDeleteSink();
  const testSink = useTestSink();
  const testSinkById = useTestSinkById();

  const seedSampleDataset = useSeedSampleDataset();
  const deleteSampleDataset = useDeleteSampleDataset();
  const [sampleActionError, setSampleActionError] = useState<string | null>(null);
  const [removeSampleDialogOpen, setRemoveSampleDialogOpen] = useState(false);
  const [removeSampleError, setRemoveSampleError] = useState<RemoveSampleErrorState>({
    kind: 'none',
  });
  // Delete confirmation dialog state
  const [deleteTarget, setDeleteTarget] = useState<
    | { kind: 'connection'; id: string; name: string }
    | { kind: 'sink'; id: string; name: string }
    | null
  >(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const allPoliciesQuery = usePolicies(
    canReadCatalog && (removeSampleDialogOpen || deleteTarget !== null),
    {
      includeArchived: true,
    },
  );

  const connections = useMemo(
    () => connectionsQuery.data ?? overviewQuery.data?.map((entry) => entry.connection) ?? [],
    [connectionsQuery.data, overviewQuery.data],
  );
  const overviewByConnectionId = useMemo(
    () => new Map((overviewQuery.data ?? []).map((entry) => [entry.connection.id, entry])),
    [overviewQuery.data],
  );
  const connectionsLoading = overviewQuery.isLoading;
  const connectionsError = overviewQuery.error ?? connectionsQuery.error;
  const connectionsFetching = overviewQuery.isFetching || connectionsQuery.isFetching;
  const refetchConnections = () =>
    void (overviewQuery.error ? overviewQuery.refetch() : connectionsQuery.refetch());
  const sinks = useMemo(() => sinksQuery.data ?? [], [sinksQuery.data]);
  const policies = useMemo(() => policiesQuery.data ?? [], [policiesQuery.data]);
  const pipelines = useMemo(() => pipelinesQuery.data ?? [], [pipelinesQuery.data]);
  const pipelineUsageReady = pipelinesQuery.isSuccess && !pipelinesQuery.isError;
  const pipelineCountByConnectionId = useMemo(() => {
    if (!pipelineUsageReady) return null;
    const counts = new Map<string, number>();
    for (const pipeline of pipelines) {
      counts.set(pipeline.connection_id, (counts.get(pipeline.connection_id) ?? 0) + 1);
    }
    return counts;
  }, [pipelineUsageReady, pipelines]);
  const pipelineCountBySinkId = useMemo(() => {
    if (!pipelineUsageReady) return null;
    const counts = new Map<string, number>();
    for (const pipeline of pipelines) {
      counts.set(pipeline.sink_id, (counts.get(pipeline.sink_id) ?? 0) + 1);
    }
    return counts;
  }, [pipelineUsageReady, pipelines]);

  // Reuse the exact per-connection snapshot query keys used by ConnectionSnapshots so we reflect
  // live discovery progress without duplicate network requests.
  const snapshotQueries = useQueries({
    queries: canReadCatalog
      ? connections.map((conn) => ({
          queryKey: ['connections', conn.id, 'snapshots'] as const,
          enabled: overviewHydrated,
          staleTime: CONNECTIONS_HYDRATION_STALE_TIME_MS,
          queryFn: ({ signal }: { signal: AbortSignal }) =>
            apiCall('get', '/connections/{id}/snapshots', {
              path: { id: conn.id },
              signal,
            }),
        }))
      : [],
  });

  const snapshotsSectionRef = useRef<HTMLElement | null>(null);
  const sourcesHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const loadSampleButtonRef = useRef<HTMLButtonElement | null>(null);
  const [removeSampleReturnFocusTarget, setRemoveSampleReturnFocusTarget] = useState<
    'sources-heading' | 'load-sample-button'
  >('sources-heading');
  const [dismissedUserIds, setDismissedUserIds] = useState<ReadonlySet<string>>(() => new Set());
  const [dismissedAnonymous, setDismissedAnonymous] = useState(false);
  const userId = user?.id ?? null;
  const dismissedOnboarding = userId
    ? dismissedUserIds.has(userId) || isOnboardingDismissed(userId)
    : dismissedAnonymous;

  const hasConnections = connections.length > 0;
  const hasSinks = sinks.length > 0;
  const sampleConnections = useMemo(
    () => connections.filter((conn) => conn.is_sample === true),
    [connections],
  );
  const sampleSinks = useMemo(() => sinks.filter((sink) => sink.is_sample === true), [sinks]);
  const sampleConnectionIds = useMemo(
    () => new Set(sampleConnections.map((conn) => conn.id)),
    [sampleConnections],
  );
  const sampleSinkIds = useMemo(() => new Set(sampleSinks.map((sink) => sink.id)), [sampleSinks]);
  const sampleRemovalPolicies = useMemo(
    () => allPoliciesQuery.data ?? policies,
    [allPoliciesQuery.data, policies],
  );
  const dependentSamplePolicies = useMemo(
    () =>
      sampleRemovalPolicies.filter(
        (policy) =>
          sampleConnectionIds.has(policy.connection_id) || sampleSinkIds.has(policy.sink_id),
      ),
    [sampleRemovalPolicies, sampleConnectionIds, sampleSinkIds],
  );
  const dependentSamplePolicyIds = useMemo(
    () => new Set(dependentSamplePolicies.map((policy) => policy.id)),
    [dependentSamplePolicies],
  );
  const dependentSamplePipelines = useMemo(
    () =>
      pipelines.filter(
        (pipeline) =>
          sampleConnectionIds.has(pipeline.connection_id) ||
          sampleSinkIds.has(pipeline.sink_id) ||
          dependentSamplePolicyIds.has(pipeline.policy_id),
      ),
    [pipelines, sampleConnectionIds, sampleSinkIds, dependentSamplePolicyIds],
  );
  const loadingSampleDependents =
    removeSampleDialogOpen &&
    canReadCatalog &&
    (allPoliciesQuery.isLoading || pipelinesQuery.isLoading);
  const sampleDependentsErrorObject =
    removeSampleDialogOpen && canReadCatalog
      ? (allPoliciesQuery.error ?? pipelinesQuery.error)
      : null;
  const sampleDependentsError = sampleDependentsErrorObject
    ? errorMessage(sampleDependentsErrorObject)
    : null;
  const hasSampleDependents =
    dependentSamplePolicies.length > 0 || dependentSamplePipelines.length > 0;
  const canCascadeDeleteSample = canAuthorPolicies && canManagePipelines;
  const missingCascadePermissionsLabel = useMemo(() => {
    const missing: string[] = [];
    if (!canAuthorPolicies) missing.push('policies:author');
    if (!canManagePipelines) missing.push('pipelines:manage');
    if (missing.length === 0) return null;
    return `Removing sample-bound dependents requires ${missing.join(' and ')} permissions.`;
  }, [canAuthorPolicies, canManagePipelines]);
  const sampleSourceCount = sampleConnections.length;
  const sampleSinkCount = sampleSinks.length;
  const sampleSnapshotCount = snapshotQueries.reduce(
    (total, query) => total + (query.data?.filter((snap) => snap.is_sample === true).length ?? 0),
    0,
  );
  const hasSampleData = sampleSourceCount > 0 || sampleSinkCount > 0;
  const isSampleBusy = seedSampleDataset.isPending || deleteSampleDataset.isPending;

  const armEmptyStateSampleFocusRestore = useDismissFocusRestore({
    isVisible: !hasConnections,
    returnFocusRef: sourcesHeadingRef,
  });

  const restoreLoadSampleFocusRef = useRef(false);

  useEffect(() => {
    if (!isSampleBusy && restoreLoadSampleFocusRef.current) {
      restoreLoadSampleFocusRef.current = false;
      if (document.activeElement === document.body) {
        loadSampleButtonRef.current?.focus();
      }
    }
  }, [isSampleBusy]);

  const handleLoadSampleDataset = () => {
    restoreLoadSampleFocusRef.current = document.activeElement === loadSampleButtonRef.current;
    setSampleActionError(null);
    seedSampleDataset.mutate(undefined, {
      onError: (err) => setSampleActionError(errorMessage(err)),
    });
  };

  const handleLoadSampleDatasetFromEmptyState = () => {
    armEmptyStateSampleFocusRestore();
    handleLoadSampleDataset();
  };

  const handleRemoveSampleDataset = (
    fallbackTarget: 'sources-heading' | 'load-sample-button' = 'sources-heading',
  ) => {
    setSampleActionError(null);
    setRemoveSampleError({ kind: 'none' });
    setRemoveSampleReturnFocusTarget(fallbackTarget);
    RemoveSampleDatasetDialog.resetIfFailed();
    setRemoveSampleDialogOpen(true);
  };

  const handleCloseRemoveSampleDialog = () => {
    RemoveSampleDatasetDialog.resetIfFailed();
    setRemoveSampleDialogOpen(false);
    setRemoveSampleError({ kind: 'none' });
  };

  const handleRetrySampleDependents = () => {
    void Promise.all([allPoliciesQuery.refetch(), pipelinesQuery.refetch()]);
  };

  const handleConfirmRemoveSampleDataset = (forceCascade = false) => {
    if (loadingSampleDependents) return;
    const shouldCascade =
      forceCascade || hasSampleDependents || removeSampleError.kind === 'cascade-conflict';
    if (shouldCascade && !canCascadeDeleteSample) {
      return;
    }
    const deletedSampleConnIds = sampleConnections.map((conn) => conn.id);
    const deletedSampleSinkIds = sampleSinks.map((sink) => sink.id);
    setRemoveSampleError({ kind: 'none' });
    deleteSampleDataset.mutate(shouldCascade ? { cascade: true } : undefined, {
      onSuccess: () => {
        for (const connId of deletedSampleConnIds) {
          connCrud.clearEditingIfDeleted(connId);
          if (connId === selectedConnectionId) {
            onSelectConnection?.(null);
          }
        }
        for (const sinkId of deletedSampleSinkIds) {
          sinkCrud.clearEditingIfDeleted(sinkId);
          if (sinkId === selectedSinkId) {
            onSelectSink?.(null);
          }
        }
        setRemoveSampleDialogOpen(false);
        setRemoveSampleError({ kind: 'none' });
      },
      onError: (err) => {
        if (isCascadeConflictError(err, shouldCascade)) {
          setRemoveSampleError({ kind: 'cascade-conflict' });
          void allPoliciesQuery.refetch();
          void pipelinesQuery.refetch();
          return;
        }
        setRemoveSampleError({ kind: 'message', message: errorMessage(err) });
      },
    });
  };
  const hasSnapshots = snapshotQueries.some((q) => (q.data?.length ?? 0) > 0);
  const snapshotsSettled = snapshotQueries.every((q) => !q.isLoading);
  const governanceReadiness = useGovernanceStageReadiness({
    enabled: canReadCatalog,
    hasConnectionsOverride: hasConnections,
    hasSnapshotsOverride: hasSnapshots,
  });
  const handleSelectStage = resolveStageSelectHandler(onSelectScreen, onNavigate);

  const nextStep = useMemo(
    () =>
      computeNextSetupStep({
        hasConnections,
        hasSinks,
        hasSnapshots,
        completedStages: governanceReadiness.completedStages,
        hasApprover: governanceReadiness.hasApprover,
        canManageConnections: canRegister,
        canReviewClassifications,
        canAuthorPolicies,
        canApprovePolicies,
        canManageUsers,
        canManagePipelines,
      }),
    [
      canApprovePolicies,
      canAuthorPolicies,
      canManagePipelines,
      canManageUsers,
      canRegister,
      canReviewClassifications,
      governanceReadiness.completedStages,
      governanceReadiness.hasApprover,
      hasConnections,
      hasSinks,
      hasSnapshots,
    ],
  );

  const needsGovernanceReadiness = hasConnections && hasSinks && hasSnapshots;

  const onboardingQueriesLoading =
    overviewQuery.isLoading ||
    sinksQuery.isLoading ||
    policiesQuery.isLoading ||
    pipelinesQuery.isLoading ||
    !snapshotsSettled ||
    (needsGovernanceReadiness && !governanceReadiness.isReady);

  const showOnboarding =
    !dismissedOnboarding &&
    overviewQuery.isSuccess &&
    sinksQuery.isSuccess &&
    policiesQuery.isSuccess &&
    pipelinesQuery.isSuccess &&
    snapshotsSettled &&
    (!needsGovernanceReadiness || governanceReadiness.isReady) &&
    !nextStep.isSetupComplete;

  const showPersistentSampleBar =
    hasSampleData && !showOnboarding && (dismissedOnboarding || !onboardingQueriesLoading);

  let firstDiscoveredSnapshot: SnapshotSelection | null = null;
  for (let i = 0; i < connections.length; i += 1) {
    const conn = connections[i];
    const snaps = snapshotQueries[i]?.data;
    if (conn && snaps && snaps.length > 0) {
      const newest = [...snaps].sort((a, b) => b.discovered_at.localeCompare(a.discovered_at))[0];
      if (newest) {
        firstDiscoveredSnapshot = { connectionId: conn.id, snapshotId: newest.id };
        break;
      }
    }
  }

  const openCatalog = () => {
    if (onNavigate) {
      onNavigate({
        screen: 'catalog',
        params: {
          ...(firstDiscoveredSnapshot?.connectionId
            ? { connectionId: firstDiscoveredSnapshot.connectionId }
            : {}),
          ...(firstDiscoveredSnapshot?.snapshotId
            ? { snapshotId: firstDiscoveredSnapshot.snapshotId }
            : {}),
        },
      });
    } else if (firstDiscoveredSnapshot) {
      onInspectSnapshot(firstDiscoveredSnapshot);
    } else {
      onSelectScreen?.('catalog');
    }
  };

  const handleReviewSnapshotClassifications = (selection: SnapshotSelection) => {
    if (onNavigate) {
      onNavigate({
        screen: 'classifications',
        params: {
          ...(selection.connectionId ? { connectionId: selection.connectionId } : {}),
          ...(selection.snapshotId ? { snapshotId: selection.snapshotId } : {}),
        },
      });
    } else {
      onSelectScreen?.('classifications');
    }
  };

  const openPipelines =
    onNavigate || onSelectScreen
      ? () => {
          if (onNavigate) {
            onNavigate({ screen: 'pipelines', params: {} });
          } else {
            onSelectScreen?.('pipelines');
          }
        }
      : undefined;

  const keysById = useMemo(() => {
    const map = new Map<string, SecretRef>();
    for (const key of connectorKeys) {
      map.set(key.id, key);
    }
    return map;
  }, [connectorKeys]);

  const connCrud = useConnectorResourceCrud({
    idPrefix: 'conn',
    emptyForm: emptyConnectionForm,
    itemToForm: connectionToForm,
    validatePayload: (form, opts) => {
      const built = validateAndBuildConnectionPayload(form, {
        ...opts,
        keys: connectorKeys,
      });
      if (built.error) {
        return {
          error: built.error,
          fieldErrors: built.fieldErrors,
          firstInvalidFieldIdSuffix: built.firstInvalidField
            ? CONNECTION_FIELD_ID_SUFFIX[built.firstInvalidField]
            : undefined,
        };
      }
      const payload = {
        name: built.name,
        kind: built.kind,
        config: built.config,
        secret_id: built.secret_id,
        ssh_tunnel_secret_id: built.ssh_tunnel_secret_id,
      };
      return {
        create: payload,
        update: payload,
        test: {
          kind: built.kind,
          config: built.config,
          secret_id: built.secret_id,
          ssh_tunnel_secret_id: built.ssh_tunnel_secret_id,
        },
      };
    },
    canReadKeys: canReadCredentialKeys,
    createMutation: createConnection,
    updateMutation: updateConnection,
    testMutation: testConnection,
    testByIdMutation: testConnectionById,
    onRequestNavigation,
  });

  const sinkCrud = useConnectorResourceCrud({
    idPrefix: 'sink',
    emptyForm: emptySinkForm,
    itemToForm: sinkToForm,
    validatePayload: (form, opts) => {
      const built = validateAndBuildSinkPayload(form, {
        ...opts,
        keys: connectorKeys,
      });
      if (built.error) {
        return {
          error: built.error,
          fieldErrors: built.fieldErrors,
          firstInvalidFieldIdSuffix: built.firstInvalidField
            ? SINK_FIELD_ID_SUFFIX[built.firstInvalidField]
            : undefined,
        };
      }
      const payload = {
        name: built.name,
        kind: built.kind,
        config: built.config,
        object_store_url: built.object_store_url,
        secret_id: built.secret_id,
        ssh_tunnel_secret_id: built.ssh_tunnel_secret_id,
      };
      return {
        create: payload,
        update: payload,
        test: {
          kind: built.kind,
          config: built.config,
          object_store_url: built.object_store_url,
          secret_id: built.secret_id,
          ssh_tunnel_secret_id: built.ssh_tunnel_secret_id,
        },
      };
    },
    canReadKeys: canReadCredentialKeys,
    createMutation: createSink,
    updateMutation: updateSink,
    testMutation: testSink,
    testByIdMutation: testSinkById,
    onRequestNavigation,
  });

  const connSaveRef = useRef(connCrud.saveEditAsync);
  const connDiscardRef = useRef(connCrud.discardEdit);
  const connAddSaveRef = useRef(connCrud.saveAddAsync);
  const connAddDiscardRef = useRef(connCrud.discardAdd);
  const sinkSaveRef = useRef(sinkCrud.saveEditAsync);
  const sinkDiscardRef = useRef(sinkCrud.discardEdit);
  const sinkAddSaveRef = useRef(sinkCrud.saveAddAsync);
  const sinkAddDiscardRef = useRef(sinkCrud.discardAdd);

  useEffect(() => {
    connSaveRef.current = connCrud.saveEditAsync;
    connDiscardRef.current = connCrud.discardEdit;
    connAddSaveRef.current = connCrud.saveAddAsync;
    connAddDiscardRef.current = connCrud.discardAdd;
    sinkSaveRef.current = sinkCrud.saveEditAsync;
    sinkDiscardRef.current = sinkCrud.discardEdit;
    sinkAddSaveRef.current = sinkCrud.saveAddAsync;
    sinkAddDiscardRef.current = sinkCrud.discardAdd;
  }, [
    connCrud.saveEditAsync,
    connCrud.discardEdit,
    connCrud.saveAddAsync,
    connCrud.discardAdd,
    sinkCrud.saveEditAsync,
    sinkCrud.discardEdit,
    sinkCrud.saveAddAsync,
    sinkCrud.discardAdd,
  ]);

  const editingConnName =
    connections.find((c) => c.id === connCrud.editingId)?.name ??
    (connCrud.editForm.name.trim() || 'this connection');
  const addingConnName = connCrud.addForm.name.trim() || 'New source connection';
  const editingSinkName =
    sinks.find((s) => s.id === sinkCrud.editingId)?.name ??
    (sinkCrud.editForm.name.trim() || 'this sink');
  const addingSinkName = sinkCrud.addForm.name.trim() || 'New target sink';

  useEffect(() => {
    if (!onRegisterDirtyGuard) return;

    type DirtyFormKey = 'edit-connection' | 'add-connection' | 'edit-sink' | 'add-sink';
    interface DirtyFormEntry {
      key: DirtyFormKey;
      name: string;
      roleLabel: string;
      validationError: string | null;
      discard: () => void;
      save: () => Promise<void>;
    }

    const dirtyForms: DirtyFormEntry[] = [];
    if (connCrud.isEditDirty) {
      dirtyForms.push({
        key: 'edit-connection',
        name: editingConnName,
        roleLabel: 'Edit source connection',
        validationError: connCrud.editValidationError,
        discard: () => connDiscardRef.current(),
        save: () => connSaveRef.current(),
      });
    }
    if (connCrud.isAddDirty) {
      dirtyForms.push({
        key: 'add-connection',
        name: addingConnName,
        roleLabel: 'New source connection',
        validationError: connCrud.addValidationError,
        discard: () => connAddDiscardRef.current(),
        save: () => connAddSaveRef.current(),
      });
    }
    if (sinkCrud.isEditDirty) {
      dirtyForms.push({
        key: 'edit-sink',
        name: editingSinkName,
        roleLabel: 'Edit target sink',
        validationError: sinkCrud.editValidationError,
        discard: () => sinkDiscardRef.current(),
        save: () => sinkSaveRef.current(),
      });
    }
    if (sinkCrud.isAddDirty) {
      dirtyForms.push({
        key: 'add-sink',
        name: addingSinkName,
        roleLabel: 'New target sink',
        validationError: sinkCrud.addValidationError,
        discard: () => sinkAddDiscardRef.current(),
        save: () => sinkAddSaveRef.current(),
      });
    }

    if (dirtyForms.length === 0) {
      onRegisterDirtyGuard(null);
      return undefined;
    }

    const firstValidationError =
      dirtyForms.find((entry) => entry.validationError !== null)?.validationError ?? null;

    if (dirtyForms.length === 1) {
      const single = dirtyForms[0]!;
      const isConnection = single.key === 'edit-connection' || single.key === 'add-connection';
      const isAdd = single.key === 'add-connection' || single.key === 'add-sink';
      onRegisterDirtyGuard({
        title: isConnection ? 'Unsaved connection changes' : 'Unsaved sink changes',
        description: isAdd ? (
          <>
            You have unsaved draft inputs for <strong>{single.name}</strong>. Save them, discard
            them, or stay on this form?
          </>
        ) : (
          <>
            You have unsaved edits on <strong>{single.name}</strong>. Save them, discard them, or
            stay on this {isConnection ? 'connection' : 'sink'}?
          </>
        ),
        saveLabel: 'Save & continue',
        canSave: firstValidationError === null,
        saveDisabledReason: firstValidationError ?? undefined,
        discard: () => single.discard(),
        save: () => single.save(),
      });
      return () => onRegisterDirtyGuard(null);
    }

    onRegisterDirtyGuard({
      title: 'Unsaved connector changes',
      description: (
        <div className="space-y-2.5">
          <p>You have unsaved changes in {dirtyForms.length} forms:</p>
          <ul className="space-y-1.5 rounded-lg border border-outline bg-slate-50 p-3">
            {dirtyForms.map((entry) => (
              <li key={entry.key} className="flex items-start gap-2 text-xs text-slate-900">
                <span
                  className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${
                    entry.validationError ? 'bg-rose-600' : 'bg-indigo-600'
                  }`}
                  aria-hidden="true"
                />
                <span>
                  <strong className="font-semibold">{entry.name}</strong> ({entry.roleLabel}) —{' '}
                  {entry.validationError ? (
                    <span className="font-medium text-rose-700">{entry.validationError}</span>
                  ) : (
                    <span className="font-medium text-indigo-700">Ready to save</span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ),
      discardLabel: 'Discard all changes',
      saveLabel: 'Save & continue',
      canSave: firstValidationError === null,
      saveDisabledReason: firstValidationError ?? undefined,
      discard: () => {
        for (const entry of dirtyForms) {
          entry.discard();
        }
      },
      save: async () => {
        for (const entry of dirtyForms) {
          await entry.save();
        }
      },
    });
    return () => onRegisterDirtyGuard(null);
  }, [
    onRegisterDirtyGuard,
    connCrud.isEditDirty,
    connCrud.editValidationError,
    editingConnName,
    connCrud.isAddDirty,
    connCrud.addValidationError,
    addingConnName,
    sinkCrud.isEditDirty,
    sinkCrud.editValidationError,
    editingSinkName,
    sinkCrud.isAddDirty,
    sinkCrud.addValidationError,
    addingSinkName,
  ]);

  const deleteTriggerRef = useRef<HTMLElement | null>(null);

  const openDeleteDialog = (
    target:
      { kind: 'connection'; id: string; name: string } | { kind: 'sink'; id: string; name: string },
  ) => {
    deleteTriggerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setDeleteError(null);
    DeleteResourceDialog.resetIfFailed();
    setDeleteTarget(target);
  };

  const handleCloseDeleteDialog = () => {
    DeleteResourceDialog.resetIfFailed();
    setDeleteTarget(null);
    setDeleteError(null);
  };

  // Shared inline "+ New Secret" dialog target
  type SecretDialogTarget =
    | 'add-connection'
    | 'edit-connection'
    | 'add-connection-ssh'
    | 'edit-connection-ssh'
    | 'add-connection-tls'
    | 'edit-connection-tls'
    | 'add-sink'
    | 'edit-sink'
    | 'add-sink-ssh'
    | 'edit-sink-ssh';

  const [secretDialogTarget, setSecretDialogTarget] = useState<SecretDialogTarget | null>(null);
  const secretTriggerRef = useRef<HTMLElement | null>(null);

  const openSecretDialog = (target: SecretDialogTarget) => {
    secretTriggerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    CreateSecretDialog.resetIfFailed();
    setSecretDialogTarget(target);
  };

  const handleCloseSecretDialog = () => {
    CreateSecretDialog.resetIfFailed();
    setSecretDialogTarget(null);
  };

  const isSshSecretDialog =
    secretDialogTarget === 'add-connection-ssh' ||
    secretDialogTarget === 'edit-connection-ssh' ||
    secretDialogTarget === 'add-sink-ssh' ||
    secretDialogTarget === 'edit-sink-ssh';

  const isTlsSecretDialog =
    secretDialogTarget === 'add-connection-tls' || secretDialogTarget === 'edit-connection-tls';

  const defaultSshCredentialMode = (() => {
    switch (secretDialogTarget) {
      case 'add-connection-ssh':
        return connCrud.addForm.sshTunnelMethod === 'password' ? 'password' : 'ssh_key';
      case 'edit-connection-ssh':
        return connCrud.editForm.sshTunnelMethod === 'password' ? 'password' : 'ssh_key';
      case 'add-sink-ssh':
        return sinkCrud.addForm.sshTunnelMethod === 'password' ? 'password' : 'ssh_key';
      case 'edit-sink-ssh':
        return sinkCrud.editForm.sshTunnelMethod === 'password' ? 'password' : 'ssh_key';
      default:
        return 'ssh_key';
    }
  })();

  const secretDialogConnectorKind = (() => {
    switch (secretDialogTarget) {
      case 'add-connection':
        return connCrud.addForm.kind;
      case 'edit-connection':
        return connCrud.editForm.kind;
      case 'add-sink':
        return sinkCrud.addForm.kind;
      case 'edit-sink':
        return sinkCrud.editForm.kind;
      default:
        return undefined;
    }
  })();

  const defaultConnectionCredentialFormat = (() => {
    switch (secretDialogTarget) {
      case 'add-connection':
        return inferDefaultConnectionCredentialFormat(connCrud.addForm.kind, connCrud.addForm.uri);
      case 'edit-connection':
        return inferDefaultConnectionCredentialFormat(
          connCrud.editForm.kind,
          connCrud.editForm.uri,
        );
      case 'add-sink':
        return inferDefaultConnectionCredentialFormat(
          sinkCrud.addForm.kind,
          sinkCrud.addForm.objectStoreUrl,
        );
      case 'edit-sink':
        return inferDefaultConnectionCredentialFormat(
          sinkCrud.editForm.kind,
          sinkCrud.editForm.objectStoreUrl,
        );
      default:
        return 'raw' as const;
    }
  })();

  const secretDialogAllowedPurposes = (() => {
    switch (secretDialogTarget) {
      case 'add-connection':
        return creatableConnectorSecretPurposes('connection', connCrud.addForm.kind);
      case 'edit-connection':
        return creatableConnectorSecretPurposes('connection', connCrud.editForm.kind);
      case 'add-connection-tls':
      case 'edit-connection-tls':
        return ['tls_client_cert'] as const;
      case 'add-sink':
        return creatableConnectorSecretPurposes('sink', sinkCrud.addForm.kind);
      case 'edit-sink':
        return creatableConnectorSecretPurposes('sink', sinkCrud.editForm.kind);
      case 'add-connection-ssh':
      case 'edit-connection-ssh':
      case 'add-sink-ssh':
      case 'edit-sink-ssh':
        return ['ssh_tunnel_credential'] as const;
      case null:
        return creatableConnectorSecretPurposes('connection', '');
    }
  })();

  const handleConfirmDelete = () => {
    if (!deleteTarget) return;
    setDeleteError(null);
    const isConnection = deleteTarget.kind === 'connection';
    const mutation = isConnection ? deleteConnection : deleteSink;
    const crud = isConnection ? connCrud : sinkCrud;
    mutation.mutate(deleteTarget.id, {
      onSuccess: () => {
        crud.clearEditingIfDeleted(deleteTarget.id);
        if (isConnection && deleteTarget.id === selectedConnectionId) {
          onSelectConnection?.(null);
        } else if (!isConnection && deleteTarget.id === selectedSinkId) {
          onSelectSink?.(null);
        }
        setDeleteTarget(null);
      },
      onError: (err) => setDeleteError(errorMessage(err)),
    });
  };

  const isDeleting = deleteConnection.isPending || deleteSink.isPending;

  const deleteImpactNotice = (() => {
    if (!deleteTarget) return undefined;

    const isConnection = deleteTarget.kind === 'connection';
    const pipelinesReady = pipelinesQuery.isSuccess && !pipelinesQuery.isError;
    const allPoliciesReady = allPoliciesQuery.isSuccess && !allPoliciesQuery.isError;
    const activePoliciesReady = policiesQuery.isSuccess && !policiesQuery.isError;
    const pipelinesLoading = pipelinesQuery.isLoading;
    const policiesLoading = allPoliciesQuery.isLoading;
    const pipelinesFailed = pipelinesQuery.isError;
    const policiesFailed = allPoliciesQuery.isError;

    const dependentPipelineNames = pipelinesReady
      ? pipelines
          .filter((p) =>
            isConnection ? p.connection_id === deleteTarget.id : p.sink_id === deleteTarget.id,
          )
          .map((p) => p.name)
      : [];

    const impactPolicies = allPoliciesReady
      ? (allPoliciesQuery.data ?? [])
      : activePoliciesReady
        ? policies
        : [];
    const matchingPolicies = impactPolicies.filter((p) =>
      isConnection ? p.connection_id === deleteTarget.id : p.sink_id === deleteTarget.id,
    );
    const dependentPolicyNames = matchingPolicies.filter((p) => !p.archived_at).map((p) => p.name);
    const dependentArchivedPolicyNames = matchingPolicies
      .filter((p) => Boolean(p.archived_at))
      .map((p) => p.name);

    let snapshotCount = 0;
    let snapshotsLoading = false;
    let snapshotsFailed = false;
    if (isConnection) {
      const connIndex = connections.findIndex((c) => c.id === deleteTarget.id);
      const snapQuery = connIndex >= 0 ? snapshotQueries[connIndex] : undefined;
      const overviewCount = overviewByConnectionId.get(deleteTarget.id)?.total_snapshot_count;
      const loadedCount = snapQuery?.data?.length ?? 0;
      snapshotCount = Math.max(loadedCount, overviewCount ?? 0);
      if (overviewCount === undefined) {
        snapshotsLoading = snapQuery?.isLoading ?? false;
        snapshotsFailed = snapQuery?.isError ?? false;
      }
    }

    const totalBlockingCount =
      dependentPipelineNames.length +
      dependentPolicyNames.length +
      dependentArchivedPolicyNames.length +
      snapshotCount;
    const anyLoading = pipelinesLoading || policiesLoading || snapshotsLoading;
    const anyFailed = pipelinesFailed || policiesFailed || snapshotsFailed;

    if (totalBlockingCount > 0) {
      return (
        <div
          data-testid="delete-impact-summary"
          className="rounded-lg border border-rose-200 bg-rose-50/70 p-3.5 text-xs text-slate-800 space-y-2"
        >
          <div className="flex items-center gap-2 font-semibold text-rose-800">
            <TriangleExclamationPoint className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Blocking dependencies ({totalBlockingCount})</span>
          </div>
          <ul className="space-y-1.5 text-xs text-slate-800">
            {dependentPipelineNames.length > 0 && (
              <li className="flex items-start gap-2">
                <span className="text-rose-700" aria-hidden="true">
                  •
                </span>
                <span className="min-w-0 wrap-anywhere">
                  <strong className="font-medium text-slate-900">
                    Pipelines ({dependentPipelineNames.length}):
                  </strong>{' '}
                  <span className="font-mono">
                    {formatCappedDependencyNames(dependentPipelineNames)}
                  </span>
                </span>
              </li>
            )}
            {dependentPolicyNames.length > 0 && (
              <li className="flex items-start gap-2">
                <span className="text-rose-700" aria-hidden="true">
                  •
                </span>
                <span className="min-w-0 wrap-anywhere">
                  <strong className="font-medium text-slate-900">
                    Policies ({dependentPolicyNames.length}):
                  </strong>{' '}
                  <span className="font-mono">
                    {formatCappedDependencyNames(dependentPolicyNames)}
                  </span>
                </span>
              </li>
            )}
            {dependentArchivedPolicyNames.length > 0 && (
              <li className="flex items-start gap-2">
                <span className="text-rose-700" aria-hidden="true">
                  •
                </span>
                <span className="min-w-0 wrap-anywhere">
                  <strong className="font-medium text-slate-900">
                    Archived policies ({dependentArchivedPolicyNames.length}):
                  </strong>{' '}
                  <span className="font-mono">
                    {formatCappedDependencyNames(dependentArchivedPolicyNames)}
                  </span>
                </span>
              </li>
            )}
            {snapshotCount > 0 && (
              <li className="flex items-start gap-2">
                <span className="text-rose-700" aria-hidden="true">
                  •
                </span>
                <span>
                  <strong className="font-medium text-slate-900">
                    Snapshots ({snapshotCount}):
                  </strong>{' '}
                  {snapshotCount} discovered {snapshotCount === 1 ? 'snapshot' : 'snapshots'}
                </span>
              </li>
            )}
          </ul>
          {(anyLoading || anyFailed) && (
            <p className="text-[11px] text-rose-800/90">
              {anyLoading
                ? 'Additional dependency checks are still loading.'
                : 'Some dependency checks could not be loaded; the server will still block deletion if other references exist.'}
            </p>
          )}
        </div>
      );
    }

    if (anyLoading) {
      return (
        <div
          data-testid="delete-impact-note"
          className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-600"
        >
          Checking dependent pipelines, policies, and snapshots…
        </div>
      );
    }

    if (anyFailed) {
      return (
        <div
          data-testid="delete-impact-note"
          className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900"
        >
          Unable to verify all dependent pipelines or policies right now. Deletion will still be
          blocked by the server if references exist.
        </div>
      );
    }

    return undefined;
  })();

  const armOnboardingFocusRestore = useDismissFocusRestore({
    isVisible: showOnboarding,
    returnFocusRef: sourcesHeadingRef,
  });
  const armSampleErrorFocusRestore = useDismissFocusRestore({
    isVisible: Boolean(sampleActionError),
    returnFocusRef: sourcesHeadingRef,
  });

  const handleDismissSampleActionError = () => {
    armSampleErrorFocusRestore();
    setSampleActionError(null);
  };

  const handleDismissOnboarding = () => {
    armOnboardingFocusRestore();
    if (userId) {
      dismissOnboarding(userId);
      setDismissedUserIds((prev) => new Set(prev).add(userId));
    } else {
      setDismissedAnonymous(true);
    }
  };

  const handleJumpToSnapshotDiscovery = () => {
    const heading = document.getElementById('snapshots-heading');
    if (heading && typeof heading.scrollIntoView === 'function') {
      heading.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    const firstScanButton = snapshotsSectionRef.current?.querySelector<HTMLButtonElement>(
      'button[data-scan-trigger="true"]:not(:disabled)',
    );
    if (firstScanButton) {
      firstScanButton.focus();
    } else if (heading) {
      heading.focus();
    }
  };

  const openScreen = (screen: ScreenId) => {
    if (onNavigate) {
      onNavigate({ screen, params: {} });
    } else {
      onSelectScreen?.(screen);
    }
  };

  const isNavigationSetupAction = (kind: NextSetupAction['kind']): boolean =>
    kind === 'open-classifications' ||
    kind === 'open-policy-editor' ||
    kind === 'open-users' ||
    kind === 'open-approvals' ||
    kind === 'open-pipelines';

  const handleNextSetupAction = (action: NextSetupAction) => {
    switch (action.kind) {
      case 'add-source':
        connCrud.setShowForm(true);
        break;
      case 'add-sink':
        sinkCrud.setShowForm(true);
        break;
      case 'jump-to-snapshots':
        handleJumpToSnapshotDiscovery();
        break;
      case 'open-classifications':
        if (firstDiscoveredSnapshot) {
          handleReviewSnapshotClassifications(firstDiscoveredSnapshot);
        } else {
          openScreen('classifications');
        }
        break;
      case 'open-policy-editor':
        openScreen('policies');
        break;
      case 'open-users':
        openScreen('users');
        break;
      case 'open-approvals':
        openScreen('approvals');
        break;
      case 'open-pipelines':
        openScreen('pipelines');
        break;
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
        actionDescription="Viewing source connections, target sinks, and discovered snapshots"
        requiredPermissions={['catalog:read']}
        username={user?.username ?? ''}
        effectivePermissions={user?.permissions ?? []}
        primaryAction={buildDefaultScreenAction(
          'connections',
          user?.permissions ?? [],
          navigateToScreen,
        )}
      />
    );
  }

  return (
    <div className="space-y-6">
      <StageHandoffBar
        activeStage="connections"
        completedStages={governanceReadiness.completedStages}
        onSelectStage={handleSelectStage}
        action={
          onNavigate || onSelectScreen
            ? {
                label: 'Open Catalog',
                onClick: openCatalog,
                disabled: !hasSnapshots,
                disabledReason: hasSnapshots
                  ? undefined
                  : hasConnections
                    ? 'Discover a snapshot on a registered source before opening the catalog'
                    : 'Register a source connection and discover a snapshot before opening the catalog',
              }
            : undefined
        }
      />
      <WorkerOfflineBanner
        workflowContext="connection tests and snapshot discovery scans"
        onOpenSystemStatus={
          onNavigate ? () => onNavigate({ screen: 'system', params: {} }) : undefined
        }
      />
      {!canRegister && (
        <PermissionNotice title="Read-only connections view" badge="View only">
          Registering, editing, testing, deleting, and scanning sources or sinks requires the
          Operator or Admin role.
        </PermissionNotice>
      )}
      {showOnboarding && (
        <section
          aria-label="Next step"
          data-testid="next-step-strip"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 border-l-4 border-l-indigo-600 bg-white px-4 py-2.5 shadow-xs"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <ArrowRight className="h-4 w-4 shrink-0 text-indigo-600" aria-hidden="true" />
            <p className="text-xs sm:text-sm text-slate-900 leading-snug">
              <strong className="font-semibold text-indigo-800">Next step:</strong>{' '}
              {nextStep.prompt}
              {!nextStep.action && nextStep.roleNote && (
                <span role="note" className="ml-1.5 text-xs text-slate-500">
                  {nextStep.roleNote}
                </span>
              )}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {nextStep.action &&
              (!isNavigationSetupAction(nextStep.action.kind) ||
                Boolean(onNavigate || onSelectScreen)) && (
                <ActionButton
                  tone="primary"
                  onClick={() => handleNextSetupAction(nextStep.action!)}
                >
                  {nextStep.action.label}
                </ActionButton>
              )}
            {onNavigate && (
              <OutlinedButton
                size="sm"
                onClick={() => onNavigate({ screen: 'pipelines', params: { wizard: 'setup' } })}
              >
                Guided Setup
              </OutlinedButton>
            )}
            {canRegister ? (
              <>
                {hasSampleData && (
                  <ActionButton
                    tone="outlined"
                    disabled={seedSampleDataset.isPending}
                    pending={deleteSampleDataset.isPending}
                    pendingLabel="Removing…"
                    onClick={() => handleRemoveSampleDataset('load-sample-button')}
                    icon={<Trash className="h-3.5 w-3.5" aria-hidden="true" />}
                  >
                    Remove Sample Data
                  </ActionButton>
                )}
                <ActionButton
                  ref={loadSampleButtonRef}
                  tone="outlined"
                  disabled={deleteSampleDataset.isPending}
                  pending={seedSampleDataset.isPending}
                  pendingLabel="Loading…"
                  onClick={handleLoadSampleDataset}
                  icon={<Sparkles className="h-3.5 w-3.5" aria-hidden="true" />}
                >
                  {hasSampleData ? 'Reload Sample Dataset' : 'Load Sample Dataset'}
                </ActionButton>
              </>
            ) : (
              nextStep.action && (
                <span className="text-[11px] text-slate-500">
                  {formatRbacRequirement('connections:manage', 'load or remove sample data')}
                </span>
              )
            )}
            <button
              type="button"
              aria-label="Dismiss next step"
              onClick={handleDismissOnboarding}
              className="rounded-md p-1 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </section>
      )}
      {showPersistentSampleBar && (
        <section
          aria-label="Sample dataset status"
          data-testid="sample-dataset-bar"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-sky-200 bg-sky-50 px-4 py-3"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <Sparkles className="h-4 w-4 shrink-0 text-sky-700" aria-hidden="true" />
            <p className="text-xs text-slate-900">
              <strong className="font-semibold">Sample Dataset Active</strong>{' '}
              <span className="text-slate-600">
                Synthetic healthcare data is loaded ({sampleSourceCount}{' '}
                {sampleSourceCount === 1 ? 'source' : 'sources'}, {sampleSinkCount}{' '}
                {sampleSinkCount === 1 ? 'sink' : 'sinks'}, {sampleSnapshotCount}{' '}
                {sampleSnapshotCount === 1 ? 'snapshot' : 'snapshots'}).
              </span>
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canRegister ? (
              <>
                <ActionButton
                  tone="outlined"
                  disabled={deleteSampleDataset.isPending}
                  pending={seedSampleDataset.isPending}
                  pendingLabel="Loading…"
                  onClick={handleLoadSampleDataset}
                >
                  Reload Sample Dataset
                </ActionButton>
                <ActionButton
                  tone="outlined-danger"
                  disabled={seedSampleDataset.isPending}
                  pending={deleteSampleDataset.isPending}
                  pendingLabel="Removing…"
                  onClick={() => handleRemoveSampleDataset('sources-heading')}
                  icon={<Trash className="h-3.5 w-3.5" aria-hidden="true" />}
                >
                  Remove Sample Data
                </ActionButton>
              </>
            ) : (
              <span className="text-xs text-sky-900">
                {formatRbacRequirement('connections:manage', 'load or remove sample data')}
              </span>
            )}
          </div>
        </section>
      )}
      {sampleActionError && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800"
        >
          <span className="min-w-0 wrap-break-word">{sampleActionError}</span>
          <button
            type="button"
            aria-label="Dismiss sample dataset error"
            onClick={handleDismissSampleActionError}
            className="shrink-0 rounded-md p-0.5 text-rose-700 transition-colors hover:bg-rose-100 hover:text-rose-900"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start">
        {/* Source Connections Card */}
        <ConnectorResourceSection
          headingId="connections-heading"
          headingRef={sourcesHeadingRef}
          className={connCrud.showForm || connCrud.editingId !== null ? 'xl:col-span-2' : undefined}
          title="Source Connections"
          subtitle="Backups and databases unbak reads from"
          headerIcon={Cloud}
          rowIcon={HardDrive}
          kindBadgeClassName="bg-slate-100 text-slate-600"
          configSummaryClassName="text-slate-600"
          resourcePluralLabel="source connections"
          addButtonLabel="Add Source"
          addFormAriaLabel="Register source connection"
          editFormAriaLabel="Edit source connection"
          idPrefix="conn"
          testButtonLabel="Test Connection"
          saveAddButtonLabel="Save Source Connection"
          loadingLabel="Loading connections…"
          errorTitle="Unable to load source connections."
          emptyState={{
            title: 'No source connections yet',
            description:
              'Connect a SQL Server backup or PostgreSQL database using structured fields and secret IDs.',
            readOnlyDescription: 'No source connections have been registered yet.',
            actionLabel: 'Register First Source',
            actionVariant: 'primary',
            secondaryAction: (
              <ActionButton
                tone="outlined"
                disabled={deleteSampleDataset.isPending}
                pending={seedSampleDataset.isPending}
                pendingLabel="Loading…"
                onClick={handleLoadSampleDatasetFromEmptyState}
                icon={<Sparkles className="h-3.5 w-3.5" aria-hidden="true" />}
              >
                Load Sample Dataset
              </ActionButton>
            ),
          }}
          items={connections}
          isLoading={connectionsLoading}
          error={connectionsError}
          isFetching={connectionsFetching}
          onRetry={refetchConnections}
          canRegister={canRegister}
          keysById={keysById}
          crud={connCrud}
          selectedItemId={selectedConnectionId}
          onSelectItem={onSelectConnection}
          searchPlaceholder="Search sources…"
          getPipelineUsageCount={
            pipelineCountByConnectionId
              ? (conn) => pipelineCountByConnectionId.get(conn.id) ?? 0
              : undefined
          }
          onOpenPipelines={openPipelines}
          renderFields={({
            mode,
            idPrefix,
            value,
            onChange,
            fieldErrors,
            baselineSecrets,
            onCreateSecret,
            onCreateSshTunnelSecret,
          }) => (
            <LazyInlineSection
              loader={ConnectionStructuredFields}
              title="Unable to load connection editor."
              loadingLabel="Loading connection fields…"
              headingLevel="h4"
            >
              <ConnectionStructuredFields
                mode={mode}
                baselineSecrets={baselineSecrets}
                idPrefix={idPrefix}
                value={value}
                onChange={onChange}
                fieldErrors={fieldErrors}
                canReadKeys={canReadCredentialKeys}
                canManageKeys={canManageKeys}
                keys={connectorKeys}
                keysQueryStatus={keysQueryStatus}
                onCreateSecret={onCreateSecret}
                onCreateSshTunnelSecret={onCreateSshTunnelSecret}
                onCreateTlsSecret={() =>
                  openSecretDialog(mode === 'add' ? 'add-connection-tls' : 'edit-connection-tls')
                }
              />
            </LazyInlineSection>
          )}
          getAutoHighlightSection={(
            prev: ConnectionFormState,
            next: ConnectionFormState,
          ): GuideSectionId | null => {
            if (prev.sslMode !== next.sslMode) return 'tls';
            if (prev.sshTunnelMethod !== next.sshTunnelMethod) return 'ssh';
            if (prev.kind !== next.kind) {
              return next.kind === 'postgres' &&
                (next.sslMode === 'verify-full' || next.sslMode === 'verify-ca')
                ? 'tls'
                : 'prerequisites';
            }
            return null;
          }}
          renderSetupGuide={({ id, value, activeSection, onSelectSection }) => (
            <LazyInlineSection
              loader={ConnectorSetupGuidePanel}
              title="Unable to load setup guide."
              loadingLabel="Loading setup guide…"
              headingLevel="h4"
            >
              <ConnectorSetupGuidePanel
                id={id}
                context={{
                  kind: resolveConnectorGuideKind(value.kind, 'mssql-bak'),
                  uri: value.uri,
                  accountName: value.accountName,
                  secretId: value.secretId,
                  host: value.host,
                  port: value.port,
                  database: value.database,
                  sslMode: value.sslMode,
                  sshTunnelMethod: value.sshTunnelMethod,
                  sshTunnelHost: value.sshTunnelHost,
                  sshTunnelPort: value.sshTunnelPort,
                }}
                activeSection={activeSection}
                onSelectSection={onSelectSection}
              />
            </LazyInlineSection>
          )}
          onRequestDelete={(conn) => {
            openDeleteDialog({ kind: 'connection', id: conn.id, name: conn.name });
          }}
          onCreateSecret={(mode) =>
            openSecretDialog(mode === 'add' ? 'add-connection' : 'edit-connection')
          }
          onCreateSshTunnelSecret={(mode) =>
            openSecretDialog(mode === 'add' ? 'add-connection-ssh' : 'edit-connection-ssh')
          }
        />

        {/* Target Sinks Card */}
        <ConnectorResourceSection
          headingId="sinks-heading"
          className={sinkCrud.showForm || sinkCrud.editingId !== null ? 'xl:col-span-2' : undefined}
          title="Target Sinks"
          subtitle="ClickHouse and Apache Iceberg destinations"
          headerIcon={Server}
          rowIcon={Layers}
          kindBadgeClassName="bg-indigo-50 text-indigo-700"
          configSummaryClassName="text-slate-500"
          resourcePluralLabel="target sinks"
          addButtonLabel="Add Sink"
          addFormAriaLabel="Register target sink"
          editFormAriaLabel="Edit target sink"
          idPrefix="sink"
          testButtonLabel="Test Sink"
          saveAddButtonLabel="Save Sink"
          loadingLabel="Loading sinks…"
          errorTitle="Unable to load target sinks."
          emptyState={{
            title: 'No target sinks yet',
            description: 'Add a ClickHouse or Apache Iceberg destination for transformed outputs.',
            readOnlyDescription: 'No target sinks have been configured yet.',
            actionLabel: 'Register Target Sink',
            actionVariant: 'outlined',
          }}
          items={sinks}
          isLoading={sinksQuery.isLoading}
          error={sinksQuery.error}
          isFetching={sinksQuery.isFetching}
          onRetry={() => void sinksQuery.refetch()}
          canRegister={canRegister}
          keysById={keysById}
          crud={sinkCrud}
          selectedItemId={selectedSinkId}
          onSelectItem={onSelectSink}
          searchPlaceholder="Search sinks…"
          getPipelineUsageCount={
            pipelineCountBySinkId ? (sink) => pipelineCountBySinkId.get(sink.id) ?? 0 : undefined
          }
          onOpenPipelines={openPipelines}
          renderFields={({
            mode,
            idPrefix,
            value,
            onChange,
            fieldErrors,
            baselineSecrets,
            onCreateSecret,
            onCreateSshTunnelSecret,
          }) => (
            <LazyInlineSection
              loader={SinkStructuredFields}
              title="Unable to load sink editor."
              loadingLabel="Loading sink fields…"
              headingLevel="h4"
            >
              <SinkStructuredFields
                mode={mode}
                baselineSecrets={baselineSecrets}
                idPrefix={idPrefix}
                value={value}
                onChange={onChange}
                fieldErrors={fieldErrors}
                canReadKeys={canReadCredentialKeys}
                canManageKeys={canManageKeys}
                keys={connectorKeys}
                keysQueryStatus={keysQueryStatus}
                onCreateSecret={onCreateSecret}
                onCreateSshTunnelSecret={onCreateSshTunnelSecret}
              />
            </LazyInlineSection>
          )}
          getAutoHighlightSection={(
            prev: SinkFormState,
            next: SinkFormState,
          ): GuideSectionId | null => {
            if (prev.sshTunnelMethod !== next.sshTunnelMethod) return 'ssh';
            if (prev.kind !== next.kind) return 'prerequisites';
            return null;
          }}
          renderSetupGuide={({ id, value, activeSection, onSelectSection }) => (
            <LazyInlineSection
              loader={ConnectorSetupGuidePanel}
              title="Unable to load setup guide."
              loadingLabel="Loading setup guide…"
              headingLevel="h4"
            >
              <ConnectorSetupGuidePanel
                id={id}
                context={{
                  kind: resolveConnectorGuideKind(value.kind, 'clickhouse'),
                  database: value.database,
                  endpoint: value.endpoint,
                  objectStoreUrl: value.objectStoreUrl,
                  accountName: value.accountName,
                  namespace: value.namespace,
                  catalogUri: value.catalogUri,
                  secretId: value.secretId,
                  sshTunnelMethod: value.sshTunnelMethod,
                  sshTunnelHost: value.sshTunnelHost,
                  sshTunnelPort: value.sshTunnelPort,
                }}
                activeSection={activeSection}
                onSelectSection={onSelectSection}
              />
            </LazyInlineSection>
          )}
          renderRowExtra={(sink) =>
            sink.object_store_url ? (
              <div className="mt-1 text-xs font-mono text-slate-600 whitespace-normal wrap-anywhere">
                {sink.object_store_url}
              </div>
            ) : null
          }
          onRequestDelete={(sink) => {
            openDeleteDialog({ kind: 'sink', id: sink.id, name: sink.name });
          }}
          onCreateSecret={(mode) => openSecretDialog(mode === 'add' ? 'add-sink' : 'edit-sink')}
          onCreateSshTunnelSecret={(mode) =>
            openSecretDialog(mode === 'add' ? 'add-sink-ssh' : 'edit-sink-ssh')
          }
        />
      </div>

      {/* Discovered Snapshots */}
      <section
        ref={snapshotsSectionRef}
        aria-labelledby="snapshots-heading"
        className="rounded-xl border border-slate-200 bg-white shadow-xs"
      >
        <div className="border-b border-slate-200 px-4 sm:px-5 py-4 flex items-center gap-2.5">
          <GitBranch className="h-5 w-5 text-indigo-600 shrink-0" aria-hidden="true" />
          <div>
            <Heading level="section" id="snapshots-heading" tabIndex={-1}>
              Discovered Snapshots
            </Heading>
            <p className="text-xs text-slate-500">Backup sets and database snapshots per source</p>
          </div>
        </div>
        <div className="p-4 sm:p-5 space-y-4">
          <AsyncSection
            isLoading={connectionsLoading}
            error={connectionsError}
            isEmpty={connections.length === 0}
            loadingLabel="Loading discovered snapshots…"
            loadingVariant="list"
            loadingCount={3}
            loadingClassName="py-2"
            errorContent={
              <p className="text-xs text-slate-500">
                Snapshots will appear once source connections load.
              </p>
            }
            empty={
              <EmptyState
                surface="plain"
                icon={GitBranch}
                title="No snapshots discovered yet"
                description={
                  canRegister
                    ? 'Snapshots appear here automatically after you register a source connection and run discovery.'
                    : 'Snapshots appear here once a source connection is registered and scanned.'
                }
                note={
                  !canRegister
                    ? formatRbacRequirement(
                        'connections:manage',
                        'register sources and run discovery scans',
                      )
                    : undefined
                }
              />
            }
          >
            {connections.map((conn) => {
              const overviewEntry = overviewByConnectionId.get(conn.id);
              return (
                <ConnectionSnapshots
                  key={conn.id}
                  connection={conn}
                  overviewTotalSnapshotCount={overviewEntry?.total_snapshot_count}
                  overviewHasMoreSnapshots={overviewEntry?.has_more_snapshots}
                  canScan={canRegister}
                  queriesEnabled={overviewHydrated}
                  onInspect={onInspectSnapshot}
                  onReviewClassifications={
                    onNavigate || onSelectScreen ? handleReviewSnapshotClassifications : undefined
                  }
                />
              );
            })}
          </AsyncSection>
        </div>
      </section>

      {removeSampleDialogOpen && (
        <DialogErrorBoundary
          title="Unable to open Remove Sample Dataset"
          chunkDescription="This dialog could not be loaded after a brief network interruption. Your current screen and session are still intact."
          description="Something went wrong while opening this dialog. Your current screen and session are still intact."
          dismissLabel="Close"
          returnFocusRef={
            removeSampleReturnFocusTarget === 'load-sample-button'
              ? loadSampleButtonRef
              : sourcesHeadingRef
          }
          onReset={() => {
            RemoveSampleDatasetDialog.reset();
          }}
          onDismiss={handleCloseRemoveSampleDialog}
        >
          <Suspense
            fallback={
              <LazyModalLoadingFallback
                title="Remove Sample Dataset"
                loadingLabel="Loading Remove Sample Dataset…"
                returnFocusRef={
                  removeSampleReturnFocusTarget === 'load-sample-button'
                    ? loadSampleButtonRef
                    : sourcesHeadingRef
                }
                onClose={handleCloseRemoveSampleDialog}
              />
            }
          >
            <RemoveSampleDatasetDialog
              open={true}
              sampleConnectionNames={sampleConnections.map((conn) => conn.name)}
              sampleSinkNames={sampleSinks.map((sink) => sink.name)}
              sampleSnapshotCount={sampleSnapshotCount}
              dependentPolicies={dependentSamplePolicies.map((policy) => ({
                id: policy.id,
                name: policy.name,
                archived: Boolean(policy.archived_at),
              }))}
              dependentPipelineNames={dependentSamplePipelines.map((pipeline) => pipeline.name)}
              loadingDependents={loadingSampleDependents}
              dependentsError={sampleDependentsError}
              onRetryDependents={handleRetrySampleDependents}
              canCascadeDelete={canCascadeDeleteSample}
              missingCascadePermissionsLabel={missingCascadePermissionsLabel}
              deleting={deleteSampleDataset.isPending}
              error={removeSampleError.kind === 'message' ? removeSampleError.message : null}
              conflictRequiresCascade={removeSampleError.kind === 'cascade-conflict'}
              onRetryWithCascade={() => handleConfirmRemoveSampleDataset(true)}
              returnFocusRef={
                removeSampleReturnFocusTarget === 'load-sample-button'
                  ? loadSampleButtonRef
                  : sourcesHeadingRef
              }
              onCancel={handleCloseRemoveSampleDialog}
              onConfirm={() => handleConfirmRemoveSampleDataset(false)}
            />
          </Suspense>
        </DialogErrorBoundary>
      )}

      {deleteTarget !== null && (
        <DialogErrorBoundary
          title={
            deleteTarget.kind === 'sink'
              ? 'Unable to open Delete Target Sink'
              : 'Unable to open Delete Source Connection'
          }
          chunkDescription="This dialog could not be loaded after a brief network interruption. Your current screen and session are still intact."
          description="Something went wrong while opening this dialog. Your current screen and session are still intact."
          dismissLabel="Close"
          returnFocusRef={deleteTriggerRef}
          onReset={() => {
            DeleteResourceDialog.reset();
          }}
          onDismiss={handleCloseDeleteDialog}
        >
          <Suspense
            fallback={
              <LazyModalLoadingFallback
                title={
                  deleteTarget.kind === 'sink' ? 'Delete Target Sink' : 'Delete Source Connection'
                }
                loadingLabel="Loading delete confirmation…"
                returnFocusRef={deleteTriggerRef}
                onClose={handleCloseDeleteDialog}
              />
            }
          >
            <DeleteResourceDialog
              key={`${deleteTarget.kind}:${deleteTarget.id}`}
              open={true}
              resourceLabel={deleteTarget.kind === 'sink' ? 'target sink' : 'source connection'}
              resourceName={deleteTarget.name}
              impactNotice={deleteImpactNotice}
              deleting={isDeleting}
              error={deleteError}
              returnFocusRef={deleteTriggerRef}
              onCancel={handleCloseDeleteDialog}
              onConfirm={handleConfirmDelete}
            />
          </Suspense>
        </DialogErrorBoundary>
      )}

      {secretDialogTarget !== null && (
        <DialogErrorBoundary
          title={
            isSshSecretDialog
              ? 'Unable to open New SSH Tunnel Secret'
              : isTlsSecretDialog
                ? 'Unable to open New TLS Client Certificate Secret'
                : 'Unable to open New Credential Secret'
          }
          chunkDescription="This dialog could not be loaded after a brief network interruption. Your current screen and unsaved changes are still intact."
          description="Something went wrong while opening this dialog. Your current screen and unsaved changes are still intact."
          dismissLabel="Close"
          returnFocusRef={secretTriggerRef}
          onReset={() => {
            CreateSecretDialog.reset();
          }}
          onDismiss={handleCloseSecretDialog}
        >
          <Suspense
            fallback={
              <LazyModalLoadingFallback
                title={
                  isSshSecretDialog
                    ? 'New SSH Tunnel Secret'
                    : isTlsSecretDialog
                      ? 'New TLS Client Certificate Secret'
                      : 'New Credential Secret'
                }
                loadingLabel="Loading secret dialog…"
                returnFocusRef={secretTriggerRef}
                onClose={handleCloseSecretDialog}
              />
            }
          >
            <CreateSecretDialog
              open={true}
              defaultPurpose={
                isSshSecretDialog
                  ? 'ssh_tunnel_credential'
                  : isTlsSecretDialog
                    ? 'tls_client_cert'
                    : 'connection_credential'
              }
              defaultSshCredentialMode={defaultSshCredentialMode}
              defaultConnectionCredentialFormat={defaultConnectionCredentialFormat}
              connectorKind={secretDialogConnectorKind}
              allowedPurposes={secretDialogAllowedPurposes}
              title={
                isSshSecretDialog
                  ? 'New SSH Tunnel Secret'
                  : isTlsSecretDialog
                    ? 'New TLS Client Certificate Secret'
                    : 'New Credential Secret'
              }
              returnFocusRef={secretTriggerRef}
              onClose={handleCloseSecretDialog}
              onCreated={(created) => {
                if (secretDialogTarget === 'add-connection') {
                  connCrud.setAddSecretId(created.id);
                } else if (secretDialogTarget === 'edit-connection') {
                  connCrud.setEditSecretId(created.id);
                } else if (secretDialogTarget === 'add-connection-ssh') {
                  connCrud.setAddSshTunnelSecretId(created.id);
                } else if (secretDialogTarget === 'edit-connection-ssh') {
                  connCrud.setEditSshTunnelSecretId(created.id);
                } else if (secretDialogTarget === 'add-connection-tls') {
                  connCrud.handleAddFormChange({
                    ...connCrud.addForm,
                    tlsClientSecretId: created.id,
                  });
                } else if (secretDialogTarget === 'edit-connection-tls') {
                  connCrud.handleEditFormChange({
                    ...connCrud.editForm,
                    tlsClientSecretId: created.id,
                  });
                } else if (secretDialogTarget === 'add-sink') {
                  sinkCrud.setAddSecretId(created.id);
                } else if (secretDialogTarget === 'edit-sink') {
                  sinkCrud.setEditSecretId(created.id);
                } else if (secretDialogTarget === 'add-sink-ssh') {
                  sinkCrud.setAddSshTunnelSecretId(created.id);
                } else if (secretDialogTarget === 'edit-sink-ssh') {
                  sinkCrud.setEditSshTunnelSecretId(created.id);
                }
                setSecretDialogTarget(null);
              }}
            />
          </Suspense>
        </DialogErrorBoundary>
      )}
    </div>
  );
}

const ConnectionScanActionButton = memo(function ConnectionScanActionButton({
  ref,
  statusStripRef,
  headingRef,
  connectionName,
  isSample,
  canScan,
  latestJob,
  isActiveJob,
  isTriggering,
  onTrigger,
}: {
  ref: RefObject<HTMLButtonElement | null>;
  statusStripRef: RefObject<HTMLDivElement | null>;
  headingRef: RefObject<HTMLHeadingElement | null>;
  connectionName: string;
  isSample: boolean;
  canScan: boolean;
  latestJob: DiscoveryJob | undefined;
  isActiveJob: boolean;
  isTriggering: boolean;
  onTrigger: () => void;
}) {
  const [timedOutJobId, setTimedOutJobId] = useState<string | null>(null);
  const pendingJobId =
    isActiveJob && latestJob?.status === 'pending' && !isTriggering ? latestJob.id : null;
  const alreadyTimedOut = pendingJobId !== null && timedOutJobId === pendingJobId;
  const nowMs = useLiveClock(pendingJobId !== null && !alreadyTimedOut);
  const pendingTimedOut =
    alreadyTimedOut || (isActiveJob && isDiscoveryPendingTimedOut(latestJob, nowMs));
  if (pendingTimedOut && !alreadyTimedOut && pendingJobId !== null) {
    setTimedOutJobId(pendingJobId);
  }
  const isQueuedNoWorker = pendingTimedOut && !isTriggering;

  const scanButtonFocusedRef = useRef(false);
  const prevQueuedNoWorkerRef = useRef(isQueuedNoWorker);

  useEffect(() => {
    const wasQueued = prevQueuedNoWorkerRef.current;
    prevQueuedNoWorkerRef.current = isQueuedNoWorker;
    if (!wasQueued && isQueuedNoWorker && scanButtonFocusedRef.current) {
      scanButtonFocusedRef.current = false;
      const active = document.activeElement;
      const activeIsDisabledScan =
        active === ref.current &&
        Boolean(ref.current?.disabled || ref.current?.getAttribute('aria-disabled') === 'true');
      if (active === null || active === document.body || activeIsDisabledScan) {
        restoreFocusOrFallback(statusStripRef.current ? statusStripRef : headingRef);
      }
    }
  }, [headingRef, isQueuedNoWorker, ref, statusStripRef]);

  if (isQueuedNoWorker) {
    return (
      <ActionButton
        ref={ref}
        data-scan-trigger="true"
        tone="outlined"
        disabled
        disabledReason="Scan is queued waiting for an active unbak-worker. Cancel the scan to start a new one."
        aria-label={`Scan queued (no worker) on ${connectionName}`}
        className="whitespace-nowrap shrink-0"
      >
        Queued (no worker)
      </ActionButton>
    );
  }

  return (
    <ActionButton
      ref={ref}
      data-scan-trigger="true"
      disabled={!canScan || isSample}
      disabledReason={
        isSample
          ? 'Sample dataset snapshots are pre-populated locally and do not run worker discovery.'
          : 'Scanning sources requires the Operator or Admin role.'
      }
      pending={isActiveJob || isTriggering}
      preserveFocusWhenPending
      pendingLabel="Scanning…"
      onFocus={() => {
        scanButtonFocusedRef.current = true;
      }}
      onBlur={(event) => {
        if (
          !event.currentTarget.disabled &&
          event.currentTarget.getAttribute('aria-disabled') !== 'true'
        ) {
          scanButtonFocusedRef.current = false;
        }
      }}
      onClick={onTrigger}
      aria-label={`Scan for snapshots on ${connectionName}`}
      pendingAriaLabel={`Scanning… for snapshots on ${connectionName}`}
      className="whitespace-nowrap shrink-0"
    >
      Scan for Snapshots
    </ActionButton>
  );
});

const ConnectionDiscoveryStatusStrip = memo(function ConnectionDiscoveryStatusStrip({
  job,
  canScan,
  isTriggering,
  isCancelling,
  onRetry,
  onCancel,
  primaryFocusRef,
  fallbackFocusRef,
  stripRef,
}: {
  job: DiscoveryJob;
  canScan: boolean;
  isTriggering: boolean;
  isCancelling: boolean;
  onRetry: () => void;
  onCancel: () => void;
  primaryFocusRef: RefObject<HTMLButtonElement | null>;
  fallbackFocusRef: RefObject<HTMLHeadingElement | null>;
  stripRef: RefObject<HTMLDivElement | null>;
}) {
  const isActiveJob = job.status === 'pending' || job.status === 'leased';
  const liveNowMs = useLiveClock(isActiveJob);
  const nowMs = liveNowMs ?? undefined;
  const pendingTimedOut = isActiveJob && isDiscoveryPendingTimedOut(job, liveNowMs);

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
      fallbackFocusRef={fallbackFocusRef}
      stripRef={stripRef}
      showTriggerBadge
      keepEmptyStatusRegion
      bannerSpacingClassName="mb-3 px-3 py-2"
    />
  );
});

const SNAPSHOT_HEADING_FOCUS_KEY = 'connection-heading';

function snapshotInspectFocusKey(snapshotId: string): string {
  return `snapshot-inspect:${snapshotId}`;
}

function ConnectionSnapshots({
  connection,
  overviewTotalSnapshotCount,
  overviewHasMoreSnapshots,
  canScan,
  queriesEnabled,
  onInspect,
  onReviewClassifications,
}: {
  connection: Connection;
  overviewTotalSnapshotCount?: number;
  overviewHasMoreSnapshots?: boolean;
  canScan: boolean;
  queriesEnabled: boolean;
  onInspect: (selection: SnapshotSelection) => void;
  onReviewClassifications?: (selection: SnapshotSelection) => void;
}) {
  const queryClient = useQueryClient();
  const snapshotsQuery = useSnapshots(connection.id, { enabled: queriesEnabled });
  const discoveryJobsQuery = useDiscoveryJobs(connection.id, { enabled: queriesEnabled });
  const triggerDiscovery = useTriggerDiscovery(connection.id);
  const cancelDiscovery = useCancelDiscovery(connection.id);
  const [loadingAllSnapshots, setLoadingAllSnapshots] = useState(false);
  const [fullHistoryLoaded, setFullHistoryLoaded] = useState(false);
  const [loadAllError, setLoadAllError] = useState<unknown>(null);
  const [snapshotExpandStatus, setSnapshotExpandStatus] = useState<string | null>(null);
  const isMountedRef = useRef(true);
  const showAllButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const snapshots = useMemo(
    () =>
      [...(snapshotsQuery.data ?? [])].sort((a, b) =>
        b.discovered_at.localeCompare(a.discovered_at),
      ),
    [snapshotsQuery.data],
  );
  const focusHandoff = useFocusHandoff([snapshots, fullHistoryLoaded]);
  const totalSnapshotCount = fullHistoryLoaded
    ? snapshots.length
    : Math.max(snapshots.length, overviewTotalSnapshotCount ?? snapshots.length);
  const hasMoreSnapshots =
    !fullHistoryLoaded &&
    overviewHasMoreSnapshots === true &&
    totalSnapshotCount > snapshots.length;

  const handleShowAllSnapshots = async () => {
    const previousSnapshotIds = new Set(snapshots.map((snap) => snap.id));
    setLoadingAllSnapshots(true);
    setLoadAllError(null);
    setSnapshotExpandStatus(null);
    try {
      const result = await snapshotsQuery.refetch();
      if (!isMountedRef.current) return;
      if (result.error) {
        setLoadAllError(result.error);
      } else {
        const sortedLoadedSnapshots = [...(result.data ?? [])].sort((a, b) =>
          b.discovered_at.localeCompare(a.discovered_at),
        );
        const firstNewSnapshot = sortedLoadedSnapshots.find(
          (snap) => !previousSnapshotIds.has(snap.id),
        );
        const activeEl = document.activeElement;
        const shouldRestoreFocus =
          activeEl === null ||
          activeEl === document.body ||
          (showAllButtonRef.current !== null &&
            activeEl instanceof Node &&
            showAllButtonRef.current.contains(activeEl));

        if (shouldRestoreFocus) {
          focusHandoff.requestFocus(
            firstNewSnapshot
              ? [snapshotInspectFocusKey(firstNewSnapshot.id), SNAPSHOT_HEADING_FOCUS_KEY]
              : [SNAPSHOT_HEADING_FOCUS_KEY],
          );
        }

        const loadedCount = sortedLoadedSnapshots.length;
        setSnapshotExpandStatus(
          `Showing all ${loadedCount} ${loadedCount === 1 ? 'snapshot' : 'snapshots'} for ${connection.name}.`,
        );
        setFullHistoryLoaded(true);
      }
    } finally {
      if (isMountedRef.current) {
        setLoadingAllSnapshots(false);
      }
    }
  };
  const latestJob = discoveryJobsQuery.data?.[0];
  const isActiveJob =
    !discoveryJobsQuery.error &&
    (latestJob?.status === 'pending' || latestJob?.status === 'leased');

  const lastCompletedIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!snapshotsQuery.isSuccess) return;
    if (latestJob?.status === 'completed' && latestJob.id !== lastCompletedIdRef.current) {
      const hadPrevious = lastCompletedIdRef.current !== null;
      lastCompletedIdRef.current = latestJob.id;
      if (hadPrevious || !snapshots.some((s) => s.id === latestJob.snapshot_id)) {
        void queryClient.invalidateQueries({
          queryKey: ['connections', connection.id, 'snapshots'],
          exact: true,
        });
        if (latestJob.snapshot_id) {
          void queryClient.invalidateQueries({
            queryKey: ['snapshots', latestJob.snapshot_id],
          });
        }
      }
    }
  }, [
    connection.id,
    latestJob?.id,
    latestJob?.snapshot_id,
    latestJob?.status,
    queryClient,
    snapshots,
    snapshotsQuery.isSuccess,
  ]);

  const { mutate: mutateTriggerDiscovery } = triggerDiscovery;
  const { mutate: mutateCancelDiscovery } = cancelDiscovery;
  const latestJobId = latestJob?.id;
  const handleTriggerDiscovery = useCallback(() => {
    mutateTriggerDiscovery();
  }, [mutateTriggerDiscovery]);
  const handleCancelDiscovery = useCallback(() => {
    if (latestJobId) {
      mutateCancelDiscovery(latestJobId);
    }
  }, [latestJobId, mutateCancelDiscovery]);

  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const setHeadingRef = useCallback(
    (node: HTMLHeadingElement | null) => {
      headingRef.current = node;
      focusHandoff.register(SNAPSHOT_HEADING_FOCUS_KEY)(node);
    },
    [focusHandoff],
  );
  const scanTriggerRef = useRef<HTMLButtonElement | null>(null);
  const statusStripRef = useRef<HTMLDivElement | null>(null);

  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Database className="h-4 w-4 text-indigo-600 shrink-0" aria-hidden="true" />
          <h3
            ref={setHeadingRef}
            tabIndex={-1}
            className="text-sm font-semibold text-slate-900 focus-ring-visible rounded-sm"
          >
            {connection.name}
          </h3>
          {connection.is_sample && <SampleBadge />}
          <span className="text-xs text-slate-500">
            ({totalSnapshotCount} snapshot{totalSnapshotCount === 1 ? '' : 's'})
          </span>
        </div>
        <ConnectionScanActionButton
          ref={scanTriggerRef}
          statusStripRef={statusStripRef}
          headingRef={headingRef}
          connectionName={connection.name}
          isSample={connection.is_sample === true}
          canScan={canScan}
          latestJob={latestJob}
          isActiveJob={isActiveJob}
          isTriggering={triggerDiscovery.isPending}
          onTrigger={handleTriggerDiscovery}
        />
      </div>
      {triggerDiscovery.error && (
        <div role="alert" className="mb-3 text-xs text-rose-700">
          {errorMessage(triggerDiscovery.error)}
        </div>
      )}
      {cancelDiscovery.error && (
        <div role="alert" className="mb-3 text-xs text-rose-700">
          {errorMessage(cancelDiscovery.error)}
        </div>
      )}
      {discoveryJobsQuery.error ? (
        <QueryErrorBanner
          compact
          error={discoveryJobsQuery.error}
          title="Unable to check discovery scan status:"
          onRetry={() => void discoveryJobsQuery.refetch()}
          isRetrying={discoveryJobsQuery.isFetching}
          returnFocusRef={scanTriggerRef}
          className="mb-3"
        />
      ) : (
        latestJob && (
          <ConnectionDiscoveryStatusStrip
            job={latestJob}
            canScan={canScan}
            isTriggering={triggerDiscovery.isPending}
            isCancelling={cancelDiscovery.isPending}
            onRetry={handleTriggerDiscovery}
            onCancel={handleCancelDiscovery}
            primaryFocusRef={scanTriggerRef}
            fallbackFocusRef={headingRef}
            stripRef={statusStripRef}
          />
        )
      )}
      <AsyncSection
        isLoading={snapshotsQuery.isLoading}
        error={
          (loadingAllSnapshots || loadAllError != null) && snapshots.length > 0
            ? null
            : snapshotsQuery.error
        }
        isEmpty={snapshots.length === 0}
        onRetry={() => void snapshotsQuery.refetch()}
        isRetrying={snapshotsQuery.isFetching}
        loadingLabel="Loading…"
        loadingVariant="compact"
        loadingCount={3}
        loadingClassName="py-2"
        errorTitle="Unable to load snapshots."
        errorClassName="mb-2"
        empty={
          <EmptyState
            compact
            icon={GitBranch}
            title="No snapshots discovered yet"
            description={
              canScan ? (
                <>
                  Click <strong>Scan for Snapshots</strong> to inspect this source with{' '}
                  <code className="font-mono">unbak-worker</code>.
                </>
              ) : (
                'No snapshots have been discovered for this source yet.'
              )
            }
            note={
              !canScan
                ? formatRbacRequirement('connections:manage', 'run discovery scans')
                : undefined
            }
            className="border-dashed bg-white/70"
          />
        }
      >
        <ul className="space-y-2">
          {snapshots.map((snap) => (
            <li
              key={snap.id}
              className="rounded-lg border border-slate-200 bg-white p-3 flex flex-wrap items-center justify-between gap-4"
            >
              <div className="space-y-1 min-w-0">
                <div className="font-mono text-sm font-semibold text-slate-900 break-all sm:break-normal">
                  {snap.snapshot_key}
                </div>
                <div className="text-xs text-slate-600 flex flex-wrap gap-x-4 gap-y-1">
                  {snap.database_name && (
                    <span>
                      Database: <strong>{snap.database_name}</strong>
                    </span>
                  )}
                  {snap.backup_lsn && <span className="font-mono">LSN {snap.backup_lsn}</span>}
                  {snap.content_hash && (
                    <span className="font-mono text-slate-500">
                      Hash: {formatShortHash(snap.content_hash)}
                    </span>
                  )}
                  <span>Discovered {new Date(snap.discovered_at).toLocaleString()}</span>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
                <OutlinedButton
                  ref={focusHandoff.register(snapshotInspectFocusKey(snap.id))}
                  onClick={() => onInspect({ connectionId: connection.id, snapshotId: snap.id })}
                  aria-label={`Inspect catalog of ${snap.snapshot_key}`}
                  className="whitespace-nowrap max-w-full"
                >
                  Inspect Catalog
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </OutlinedButton>
                {onReviewClassifications && (
                  <OutlinedButton
                    tone="primary"
                    onClick={() =>
                      onReviewClassifications({ connectionId: connection.id, snapshotId: snap.id })
                    }
                    aria-label={`Review classifications of ${snap.snapshot_key}`}
                    className="whitespace-nowrap max-w-full"
                  >
                    Review Classifications
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </OutlinedButton>
                )}
              </div>
            </li>
          ))}
        </ul>
        {hasMoreSnapshots && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white/80 px-3 py-2 text-xs text-slate-600">
            <span>
              Showing {snapshots.length} most recent of {totalSnapshotCount} snapshots.
            </span>
            <ActionButton
              ref={showAllButtonRef}
              tone="outlined"
              pending={loadingAllSnapshots}
              pendingLabel="Loading all snapshots…"
              onClick={() => void handleShowAllSnapshots()}
              aria-label={`Show all snapshots for ${connection.name}`}
              pendingAriaLabel={`Loading all snapshots… for ${connection.name}`}
              size="sm"
              className="whitespace-nowrap shrink-0"
            >
              Show all snapshots
            </ActionButton>
          </div>
        )}
        {loadAllError != null && (
          <div role="alert" className="mt-2 text-xs text-rose-700">
            {errorMessage(loadAllError)}
          </div>
        )}
      </AsyncSection>
      <LiveStatusRegion message={snapshotExpandStatus} variant="inline" className="sr-only" />
    </div>
  );
}
