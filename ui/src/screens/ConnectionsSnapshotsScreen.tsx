import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRight,
  Cloud,
  Database,
  GitBranch,
  HardDrive,
  Layers,
  Loader2,
  RefreshCw,
  Server,
  Sparkles,
  Trash2,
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
  useSystemStatus,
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
import type { PickerQueryStatus } from '../components/PickerQueryState';
import {
  CONNECTION_FIELD_ID_SUFFIX,
  ConnectionStructuredFields,
  SINK_FIELD_ID_SUFFIX,
  SinkStructuredFields,
  connectionToForm,
  creatableConnectorSecretPurposes,
  emptyConnectionForm,
  emptySinkForm,
  sinkToForm,
  validateAndBuildConnectionPayload,
  validateAndBuildSinkPayload,
  type ConnectionFormState,
  type SinkFormState,
} from '../components/ConnectorFormFields';
import { ConnectorResourceSection } from '../components/ConnectorResourceSection';
import { ConnectorSetupGuidePanel } from '../components/ConnectorSetupGuidePanel';
import { resolveConnectorGuideKind, type GuideSectionId } from '../lib/connectorSetupGuides';
import { WorkerOfflineBanner } from '../components/WorkerFleetStatus';
import { inferDefaultConnectionCredentialFormat } from '../components/ConnectionCredentialFields';
import { CreateSecretDialog } from '../components/CreateSecretDialog';
import { AsyncSection } from '../components/AsyncSection';
import { DeleteResourceDialog } from '../components/DeleteResourceDialog';
import { RemoveSampleDatasetDialog } from '../components/RemoveSampleDatasetDialog';
import { EmptyState } from '../components/EmptyState';
import { PermissionNotice } from '../components/PermissionNotice';
import { ActionButton, OutlinedButton } from '../components/FormControls';
import { PermissionGateNotice } from '../components/PermissionGateNotice';
import type { SnapshotSelection } from '../components/SnapshotPicker';
import { StageHandoffBar } from '../components/StageHandoffBar';
import { SampleBadge } from '../components/StatusBadge';
import { StepStatusIndicator } from '../components/StepStatusIndicator';
import { useConnectorResourceCrud } from '../components/useConnectorResourceCrud';
import { useSession } from '../context/SessionContext';
import type { RegisterDirtyGuard, RequestNavigation } from '../lib/dirtyGuard';
import { formatShortHash } from '../lib/format';
import { resolveStageSelectHandler, useGovernanceStageReadiness } from '../lib/governanceStages';
import { restoreFocusOrFallback, useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import {
  computeOnboardingState,
  dismissOnboarding,
  isOnboardingDismissed,
  type OnboardingStepAction,
} from '../lib/onboarding';
import { formatRbacRequirement } from '../lib/rbacGuidance';
import type { AppRoute } from '../lib/router';
import { buildDefaultScreenAction } from '../lib/screenAccess';

type RemoveSampleErrorState =
  | { readonly kind: 'none' }
  | { readonly kind: 'cascade-conflict' }
  | { readonly kind: 'message'; readonly message: string };

function isCascadeConflictError(err: unknown, usedCascade: boolean): boolean {
  if (err instanceof ApiClientError && err.status === 409 && !usedCascade) {
    return true;
  }
  return errorMessage(err, '').toLowerCase().includes('cascade=true');
}

interface ConnectionsSnapshotsScreenProps {
  selectedConnectionId?: string | null;
  selectedSinkId?: string | null;
  onInspectSnapshot: (selection: SnapshotSelection) => void;
  onSelectScreen?: (screen: ScreenId) => void;
  onNavigate?: (route: AppRoute) => boolean;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onRequestNavigation?: RequestNavigation;
}

export function ConnectionsSnapshotsScreen({
  selectedConnectionId = null,
  selectedSinkId = null,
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
  const canManageUsers = hasPermission('users:manage');
  const canAuthorPolicies = hasPermission('policies:author');
  const canManagePipelines = hasPermission('pipelines:manage');

  const overviewQuery = useConnectionsOverview({ enabled: canReadCatalog });
  const connectionsQuery = useConnections({
    enabled: canReadCatalog && overviewQuery.isSuccess,
  });
  const sinksQuery = useSinks({ enabled: canReadCatalog });
  const policiesQuery = usePolicies(canReadCatalog);
  const pipelinesQuery = usePipelines(canReadCatalog);
  const systemStatusQuery = useSystemStatus();
  const isEphemeralStorage = systemStatusQuery.data?.ephemeral === true;
  const ignoredDatabaseUrl = systemStatusQuery.data?.ignored_database_url === true;
  const keysQuery = useKeys(canReadCatalog && canReadKeys);
  const credentialKeysQuery = useCredentialKeys(canReadCatalog && canRegister && !canReadKeys);
  const activeKeysQuery = canReadKeys ? keysQuery : credentialKeysQuery;
  const {
    isLoading: keysLoading,
    error: keysError,
    isFetching: keysFetching,
    refetch: refetchKeys,
  } = activeKeysQuery;
  const keysQueryStatus = useMemo<PickerQueryStatus>(
    () => ({
      isLoading: keysLoading,
      error: keysError,
      isFetching: keysFetching,
      onRetry: () => void refetchKeys(),
    }),
    [keysLoading, keysError, keysFetching, refetchKeys],
  );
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
  const removalPoliciesQuery = usePolicies(canReadCatalog && removeSampleDialogOpen, {
    includeArchived: true,
  });

  const connections = useMemo(
    () => connectionsQuery.data ?? overviewQuery.data?.map((entry) => entry.connection) ?? [],
    [connectionsQuery.data, overviewQuery.data],
  );
  const connectionsLoading = overviewQuery.isLoading;
  const connectionsError = overviewQuery.error ?? connectionsQuery.error;
  const connectionsFetching = overviewQuery.isFetching || connectionsQuery.isFetching;
  const refetchConnections = () =>
    void (overviewQuery.error ? overviewQuery.refetch() : connectionsQuery.refetch());
  const sinks = useMemo(() => sinksQuery.data ?? [], [sinksQuery.data]);
  const policies = useMemo(() => policiesQuery.data ?? [], [policiesQuery.data]);
  const pipelines = useMemo(() => pipelinesQuery.data ?? [], [pipelinesQuery.data]);

  // Reuse the exact per-connection snapshot query keys used by ConnectionSnapshots so we reflect
  // live discovery progress without duplicate network requests.
  const snapshotQueries = useQueries({
    queries: canReadCatalog
      ? connections.map((conn) => ({
          queryKey: ['connections', conn.id, 'snapshots'] as const,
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
    () => removalPoliciesQuery.data ?? policies,
    [removalPoliciesQuery.data, policies],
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
    (removalPoliciesQuery.isLoading || pipelinesQuery.isLoading);
  const sampleDependentsErrorObject =
    removeSampleDialogOpen && canReadCatalog
      ? (removalPoliciesQuery.error ?? pipelinesQuery.error)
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
    setRemoveSampleDialogOpen(true);
  };

  const handleRetrySampleDependents = () => {
    void Promise.all([removalPoliciesQuery.refetch(), pipelinesQuery.refetch()]);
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
        }
        for (const sinkId of deletedSampleSinkIds) {
          sinkCrud.clearEditingIfDeleted(sinkId);
        }
        setRemoveSampleDialogOpen(false);
        setRemoveSampleError({ kind: 'none' });
      },
      onError: (err) => {
        if (isCascadeConflictError(err, shouldCascade)) {
          setRemoveSampleError({ kind: 'cascade-conflict' });
          void removalPoliciesQuery.refetch();
          void pipelinesQuery.refetch();
          return;
        }
        setRemoveSampleError({ kind: 'message', message: errorMessage(err) });
      },
    });
  };
  const hasSnapshots = snapshotQueries.some((q) => (q.data?.length ?? 0) > 0);
  const hasPolicies = policies.length > 0;
  const hasPipelines = pipelines.length > 0;
  const snapshotsSettled = snapshotQueries.every((q) => !q.isLoading);
  const governanceReadiness = useGovernanceStageReadiness({
    enabled: canReadCatalog,
    hasConnectionsOverride: hasConnections,
    hasSnapshotsOverride: hasSnapshots,
  });
  const handleSelectStage = resolveStageSelectHandler(onSelectScreen, onNavigate);

  const hasApprover = governanceReadiness.hasApprover ?? false;
  const approverReadinessLoaded = !canReadCatalog || governanceReadiness.hasApprover !== undefined;

  const onboarding = useMemo(
    () =>
      computeOnboardingState({
        hasConnections,
        hasSinks,
        hasSnapshots,
        hasApprover,
        hasPolicies,
        hasPipelines,
        canManageConnections: canRegister,
        canManageUsers,
        canAuthorPolicies,
        canManagePipelines,
      }),
    [
      canAuthorPolicies,
      canManagePipelines,
      canManageUsers,
      canRegister,
      hasApprover,
      hasConnections,
      hasPipelines,
      hasPolicies,
      hasSinks,
      hasSnapshots,
    ],
  );

  const onboardingQueriesLoading =
    overviewQuery.isLoading ||
    sinksQuery.isLoading ||
    policiesQuery.isLoading ||
    pipelinesQuery.isLoading ||
    !snapshotsSettled ||
    !approverReadinessLoaded;

  const showOnboarding =
    !dismissedOnboarding &&
    overviewQuery.isSuccess &&
    sinksQuery.isSuccess &&
    policiesQuery.isSuccess &&
    pipelinesQuery.isSuccess &&
    snapshotsSettled &&
    approverReadinessLoaded &&
    !onboarding.isSetupComplete;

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

  // Delete confirmation dialog state
  const [deleteTarget, setDeleteTarget] = useState<
    | { kind: 'connection'; id: string; name: string }
    | { kind: 'sink'; id: string; name: string }
    | null
  >(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Shared inline "+ New Secret" dialog target
  const [secretDialogTarget, setSecretDialogTarget] = useState<
    | 'add-connection'
    | 'edit-connection'
    | 'add-connection-ssh'
    | 'edit-connection-ssh'
    | 'add-connection-tls'
    | 'edit-connection-tls'
    | 'add-sink'
    | 'edit-sink'
    | 'add-sink-ssh'
    | 'edit-sink-ssh'
    | null
  >(null);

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
        setDeleteTarget(null);
      },
      onError: (err) => setDeleteError(errorMessage(err)),
    });
  };

  const isDeleting = deleteConnection.isPending || deleteSink.isPending;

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

  const handleOnboardingAction = (action: OnboardingStepAction) => {
    switch (action.kind) {
      case 'load-sample-dataset':
        handleLoadSampleDataset();
        break;
      case 'add-source':
        connCrud.setShowForm(true);
        break;
      case 'add-sink':
        sinkCrud.setShowForm(true);
        break;
      case 'jump-to-snapshots':
        handleJumpToSnapshotDiscovery();
        break;
      case 'open-catalog':
        openCatalog();
        break;
      case 'open-users':
        if (onNavigate) {
          onNavigate({ screen: 'users', params: {} });
        } else {
          onSelectScreen?.('users');
        }
        break;
      case 'open-policy-editor':
        if (onNavigate) {
          onNavigate({ screen: 'policies', params: {} });
        } else {
          onSelectScreen?.('policies');
        }
        break;
      case 'open-pipelines':
        if (onNavigate) {
          onNavigate({ screen: 'pipelines', params: {} });
        } else {
          onSelectScreen?.('pipelines');
        }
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
                title: hasSnapshots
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
          onNavigate
            ? () => onNavigate({ screen: 'security', params: { tab: 'system' } })
            : undefined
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
          aria-labelledby="getting-started-heading"
          className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-baseline gap-2.5">
              <h2 id="getting-started-heading" className="text-sm font-semibold text-slate-900">
                Getting Started
              </h2>
              <span className="text-xs text-slate-500">
                {onboarding.completedCount} of {onboarding.totalCount} complete
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {canRegister ? (
                <>
                  {hasSampleData && (
                    <ActionButton
                      tone="outlined"
                      disabled={isSampleBusy}
                      pending={deleteSampleDataset.isPending}
                      pendingLabel="Removing…"
                      onClick={() => handleRemoveSampleDataset('load-sample-button')}
                      icon={<Trash2 className="h-3.5 w-3.5" aria-hidden="true" />}
                      className="rounded-full px-3 py-1.5 text-xs font-semibold"
                    >
                      Remove Sample Data
                    </ActionButton>
                  )}
                  <ActionButton
                    ref={loadSampleButtonRef}
                    tone="primary"
                    disabled={isSampleBusy}
                    pending={seedSampleDataset.isPending}
                    pendingLabel="Loading…"
                    onClick={handleLoadSampleDataset}
                    icon={<Sparkles className="h-3.5 w-3.5" aria-hidden="true" />}
                    className="rounded-full px-3.5 py-1.5 text-xs font-semibold"
                  >
                    {hasSampleData ? 'Reload Sample Dataset' : 'Load Sample Dataset'}
                  </ActionButton>
                </>
              ) : (
                <span className="text-[11px] text-slate-500">
                  {formatRbacRequirement('connections:manage', 'load or remove sample data')}
                </span>
              )}
              <button
                type="button"
                aria-label="Dismiss Getting Started"
                onClick={handleDismissOnboarding}
                className="rounded-md p-1 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          </div>
          {isEphemeralStorage && (
            <div
              data-testid="getting-started-ephemeral-note"
              className="mt-3 flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden="true" />
              <p className="leading-snug">
                <strong className="font-semibold text-amber-950">
                  Setup resets on server restart.
                </strong>{' '}
                unbak-server is running with ephemeral in-memory storage.
                {ignoredDatabaseUrl ? ' DATABASE_URL is configured and ignored in this build.' : ''}
              </p>
            </div>
          )}
          <ol className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-5">
            {onboarding.steps.map((step, index) => {
              const isActive = index === onboarding.activeIndex;
              const isApproverHighlight = step.id === 'approver' && !step.done;
              const canRunAction =
                Boolean(step.action) &&
                ((step.action?.kind !== 'open-policy-editor' &&
                  step.action?.kind !== 'open-pipelines' &&
                  step.action?.kind !== 'open-users') ||
                  Boolean(onNavigate || onSelectScreen));
              const showStepAction =
                Boolean(step.action) && canRunAction && (isActive || isApproverHighlight);
              return (
                <li
                  key={step.id}
                  aria-current={isActive ? 'step' : undefined}
                  className={
                    step.done
                      ? 'flex flex-col justify-between rounded-lg border border-emerald-200 bg-emerald-50/50 p-3.5'
                      : isActive
                        ? 'flex flex-col justify-between rounded-lg border border-indigo-300 bg-indigo-50/50 p-3.5'
                        : isApproverHighlight
                          ? 'flex flex-col justify-between rounded-lg border border-amber-300 bg-amber-50/60 p-3.5'
                          : 'flex flex-col justify-between rounded-lg border border-slate-200 bg-slate-50/50 p-3.5'
                  }
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={
                          step.done
                            ? 'text-xs font-semibold text-emerald-900'
                            : isActive
                              ? 'text-xs font-semibold text-indigo-800'
                              : isApproverHighlight
                                ? 'text-xs font-semibold text-amber-950'
                                : 'text-xs font-semibold text-slate-700'
                        }
                      >
                        {step.title}
                      </span>
                      <StepStatusIndicator
                        status={step.done ? 'complete' : isActive ? 'current' : 'incomplete'}
                        prefix=" "
                      />
                    </div>
                    <p
                      className={
                        isActive || isApproverHighlight
                          ? 'mt-1 text-xs text-slate-600'
                          : 'mt-1 text-xs text-slate-500'
                      }
                    >
                      {step.description}
                    </p>
                  </div>
                  {step.done && step.doneAction && (onNavigate || onSelectScreen) && (
                    <div className="mt-2.5">
                      <button
                        type="button"
                        onClick={() => handleOnboardingAction(step.doneAction!)}
                        className="inline-flex items-center text-xs font-semibold text-emerald-900 underline underline-offset-2 hover:text-emerald-950"
                      >
                        {step.doneAction.label}
                      </button>
                    </div>
                  )}
                  {showStepAction && (
                    <div className="mt-2.5">
                      <button
                        type="button"
                        onClick={() => handleOnboardingAction(step.action!)}
                        className="inline-flex items-center text-xs font-semibold text-indigo-800 underline underline-offset-2 hover:text-indigo-900"
                      >
                        {step.action!.label}
                      </button>
                    </div>
                  )}
                  {isActive && !step.action && step.roleNote && (
                    <p role="note" className="mt-2.5 text-[11px] text-slate-500">
                      {step.roleNote}
                    </p>
                  )}
                </li>
              );
            })}
          </ol>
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
                  disabled={isSampleBusy}
                  pending={seedSampleDataset.isPending}
                  pendingLabel="Loading…"
                  onClick={handleLoadSampleDataset}
                  className="rounded-full px-3.5 py-1.5 text-xs font-semibold"
                >
                  Reload Sample Dataset
                </ActionButton>
                <ActionButton
                  tone="outlined-danger"
                  disabled={isSampleBusy}
                  pending={deleteSampleDataset.isPending}
                  pendingLabel="Removing…"
                  onClick={() => handleRemoveSampleDataset('sources-heading')}
                  icon={<Trash2 className="h-3.5 w-3.5" aria-hidden="true" />}
                  className="rounded-full px-3.5 py-1.5 text-xs font-semibold"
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
                disabled={isSampleBusy}
                pending={seedSampleDataset.isPending}
                pendingLabel="Loading…"
                onClick={handleLoadSampleDatasetFromEmptyState}
                icon={<Sparkles className="h-3.5 w-3.5" aria-hidden="true" />}
                className="rounded-full px-4 py-2 text-xs font-semibold"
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
          renderFields={({
            mode,
            idPrefix,
            value,
            onChange,
            fieldErrors,
            onCreateSecret,
            onCreateSshTunnelSecret,
          }) => (
            <ConnectionStructuredFields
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
                setSecretDialogTarget(mode === 'add' ? 'add-connection-tls' : 'edit-connection-tls')
              }
            />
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
          )}
          onRequestDelete={(conn) => {
            setDeleteError(null);
            setDeleteTarget({ kind: 'connection', id: conn.id, name: conn.name });
          }}
          onCreateSecret={(mode) =>
            setSecretDialogTarget(mode === 'add' ? 'add-connection' : 'edit-connection')
          }
          onCreateSshTunnelSecret={(mode) =>
            setSecretDialogTarget(mode === 'add' ? 'add-connection-ssh' : 'edit-connection-ssh')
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
          renderFields={({
            idPrefix,
            value,
            onChange,
            fieldErrors,
            onCreateSecret,
            onCreateSshTunnelSecret,
          }) => (
            <SinkStructuredFields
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
          )}
          renderRowExtra={(sink) =>
            sink.object_store_url ? (
              <div className="mt-1 text-xs font-mono text-slate-600 whitespace-normal wrap-anywhere">
                {sink.object_store_url}
              </div>
            ) : null
          }
          onRequestDelete={(sink) => {
            setDeleteError(null);
            setDeleteTarget({ kind: 'sink', id: sink.id, name: sink.name });
          }}
          onCreateSecret={(mode) =>
            setSecretDialogTarget(mode === 'add' ? 'add-sink' : 'edit-sink')
          }
          onCreateSshTunnelSecret={(mode) =>
            setSecretDialogTarget(mode === 'add' ? 'add-sink-ssh' : 'edit-sink-ssh')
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
            <h2
              id="snapshots-heading"
              tabIndex={-1}
              className="text-base font-semibold text-slate-900"
            >
              Discovered Snapshots
            </h2>
            <p className="text-xs text-slate-500">Backup sets and database snapshots per source</p>
          </div>
        </div>
        <div className="p-4 sm:p-5 space-y-4">
          <AsyncSection
            isLoading={connectionsLoading}
            error={connectionsError}
            isEmpty={connections.length === 0}
            loadingLabel="Loading discovered snapshots…"
            loadingClassName="py-4"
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
            {connections.map((conn) => (
              <ConnectionSnapshots
                key={conn.id}
                connection={conn}
                canScan={canRegister}
                onInspect={onInspectSnapshot}
                onReviewClassifications={
                  onNavigate || onSelectScreen ? handleReviewSnapshotClassifications : undefined
                }
              />
            ))}
          </AsyncSection>
        </div>
      </section>

      <RemoveSampleDatasetDialog
        open={removeSampleDialogOpen}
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
        onCancel={() => {
          setRemoveSampleDialogOpen(false);
          setRemoveSampleError({ kind: 'none' });
        }}
        onConfirm={() => handleConfirmRemoveSampleDataset(false)}
      />

      <DeleteResourceDialog
        key={deleteTarget ? `${deleteTarget.kind}:${deleteTarget.id}` : 'closed'}
        open={deleteTarget !== null}
        resourceLabel={deleteTarget?.kind === 'sink' ? 'target sink' : 'source connection'}
        resourceName={deleteTarget?.name ?? ''}
        deleting={isDeleting}
        error={deleteError}
        onCancel={() => {
          setDeleteTarget(null);
          setDeleteError(null);
        }}
        onConfirm={handleConfirmDelete}
      />

      <CreateSecretDialog
        open={secretDialogTarget !== null}
        defaultPurpose={
          isSshSecretDialog
            ? 'ssh_tunnel_credential'
            : isTlsSecretDialog
              ? 'tls_client_cert'
              : 'connection_credential'
        }
        defaultSshCredentialMode={defaultSshCredentialMode}
        defaultConnectionCredentialFormat={defaultConnectionCredentialFormat}
        allowedPurposes={secretDialogAllowedPurposes}
        title={
          isSshSecretDialog
            ? 'New SSH Tunnel Secret'
            : isTlsSecretDialog
              ? 'New TLS Client Certificate Secret'
              : 'New Credential Secret'
        }
        onClose={() => setSecretDialogTarget(null)}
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
            connCrud.handleAddFormChange({ ...connCrud.addForm, tlsClientSecretId: created.id });
          } else if (secretDialogTarget === 'edit-connection-tls') {
            connCrud.handleEditFormChange({ ...connCrud.editForm, tlsClientSecretId: created.id });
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
    </div>
  );
}

const WORKER_PENDING_TIMEOUT_MS = 15_000;

function formatRelativeTime(iso: string, nowMs: number = Date.now()): string {
  const diffMs = nowMs - Date.parse(iso);
  if (Number.isNaN(diffMs) || diffMs < 1_000) return 'just now';
  const secs = Math.floor(diffMs / 1_000);
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function DiscoveryStatusStrip({
  job,
  nowMs,
  pendingTimedOut,
  canScan,
  isTriggering,
  isCancelling,
  onRetry,
  onCancel,
  scanTriggerRef,
  headingRef,
}: {
  job: DiscoveryJob;
  nowMs?: number;
  pendingTimedOut: boolean;
  canScan: boolean;
  isTriggering: boolean;
  isCancelling: boolean;
  onRetry: () => void;
  onCancel: () => void;
  scanTriggerRef: RefObject<HTMLButtonElement | null>;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const isFailed = job.status === 'failed';
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const scanAgainButtonRef = useRef<HTMLButtonElement | null>(null);
  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  const focusInStripRef = useRef(false);
  const prevStatusRef = useRef<DiscoveryJob['status']>(job.status);

  const armUnmountFocusRestore = useDismissFocusRestore({
    isVisible: true,
    returnFocusRef: canScan ? scanTriggerRef : headingRef,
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
        ? [retryButtonRef, scanTriggerRef, headingRef]
        : job.status === 'cancelled'
          ? [scanAgainButtonRef, scanTriggerRef, headingRef]
          : job.status === 'pending' || job.status === 'leased'
            ? [cancelButtonRef, headingRef]
            : [scanTriggerRef, headingRef];

    for (const target of targets) {
      const element = target.current;
      if (!element || !element.isConnected) continue;
      if (element instanceof HTMLButtonElement && element.disabled) continue;
      restoreFocusOrFallback(target);
      if (document.activeElement === element) return;
    }
    restoreFocusOrFallback(headingRef);
  }, [job.status, scanTriggerRef, headingRef]);

  let statusClassName: string | undefined;
  let statusIcon: ReactNode = null;
  let statusMessage: ReactNode = null;
  let statusTrailing: ReactNode = null;

  if (job.status === 'pending') {
    if (pendingTimedOut) {
      statusClassName =
        'mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900';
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
          {canScan && (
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
        'mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-700';
      statusIcon = (
        <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600 shrink-0" aria-hidden="true" />
      );
      statusMessage = 'Discovery scan queued — waiting for an active unbak-worker…';
      statusTrailing = (
        <span className="inline-flex items-center gap-2.5 shrink-0">
          <span className="font-mono tabular-nums text-slate-500 whitespace-nowrap">
            {formatRelativeTime(job.created_at, nowMs)}
          </span>
          {canScan && (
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
      'mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-xs text-indigo-900';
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
        {canScan && (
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
      'mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700';
    statusMessage = 'Discovery scan cancelled.';
    statusTrailing = (
      <span className="inline-flex items-center gap-2.5 shrink-0">
        <span className="text-slate-500 whitespace-nowrap">
          {formatRelativeTime(job.finished_at ?? job.created_at, nowMs)}
        </span>
        {canScan && (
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
      'mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50/80 px-3 py-2 text-xs text-emerald-900';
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
      <span className="text-emerald-700 whitespace-nowrap">
        {formatRelativeTime(job.finished_at ?? job.created_at, nowMs)}
      </span>
    );
  }

  const isSchedulerTriggered = job.trigger_source === 'scheduler';
  const triggerBadge = (
    <span
      data-testid="discovery-trigger-source"
      className={
        isSchedulerTriggered
          ? 'inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-800 whitespace-nowrap shrink-0'
          : 'inline-flex items-center rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600 whitespace-nowrap shrink-0'
      }
    >
      {isSchedulerTriggered ? 'System scheduler' : 'Manual scan'}
    </span>
  );

  return (
    <div onFocus={handleStripFocus} onBlur={handleStripBlur}>
      <div className={statusClassName}>
        <div
          className={statusMessage ? 'inline-flex flex-wrap items-center gap-2 min-w-0' : undefined}
        >
          {statusIcon}
          {statusMessage && triggerBadge}
          <div
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className={statusMessage ? 'min-w-0' : undefined}
          >
            {statusMessage}
          </div>
        </div>
        {statusTrailing}
      </div>
      {isFailed && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
          <div className="inline-flex flex-wrap items-center gap-2 min-w-0">
            {triggerBadge}
            <span role="alert" className="min-w-0 wrap-break-word">
              <strong className="font-semibold">Discovery scan failed:</strong>{' '}
              {job.error_detail ?? 'Worker reported an error while scanning this source.'}
            </span>
          </div>
          {canScan && (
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

function ConnectionSnapshots({
  connection,
  canScan,
  onInspect,
  onReviewClassifications,
}: {
  connection: Connection;
  canScan: boolean;
  onInspect: (selection: SnapshotSelection) => void;
  onReviewClassifications?: (selection: SnapshotSelection) => void;
}) {
  const queryClient = useQueryClient();
  const snapshotsQuery = useSnapshots(connection.id);
  const discoveryJobsQuery = useDiscoveryJobs(connection.id);
  const triggerDiscovery = useTriggerDiscovery(connection.id);
  const cancelDiscovery = useCancelDiscovery(connection.id);

  const snapshots = useMemo(
    () =>
      [...(snapshotsQuery.data ?? [])].sort((a, b) =>
        b.discovered_at.localeCompare(a.discovered_at),
      ),
    [snapshotsQuery.data],
  );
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

  const liveNowMs = useLiveClock(isActiveJob);
  const nowMs = liveNowMs ?? undefined;

  const pendingTimedOut =
    isActiveJob &&
    latestJob?.status === 'pending' &&
    !Number.isNaN(Date.parse(latestJob.created_at)) &&
    liveNowMs !== null &&
    liveNowMs - Date.parse(latestJob.created_at) >= WORKER_PENDING_TIMEOUT_MS;

  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const scanTriggerRef = useRef<HTMLButtonElement | null>(null);

  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Database className="h-4 w-4 text-indigo-600 shrink-0" aria-hidden="true" />
          <h3 ref={headingRef} tabIndex={-1} className="text-sm font-semibold text-slate-900">
            {connection.name}
          </h3>
          {connection.is_sample && <SampleBadge />}
          <span className="text-xs text-slate-500">
            ({snapshots.length} snapshot{snapshots.length === 1 ? '' : 's'})
          </span>
        </div>
        {pendingTimedOut && !triggerDiscovery.isPending ? (
          <ActionButton
            data-scan-trigger="true"
            tone="outlined"
            disabled
            disabledReason="Scan is queued waiting for an active unbak-worker. Cancel the scan to start a new one."
            aria-label={`Scan queued (no worker) on ${connection.name}`}
            className="rounded-full px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0"
          >
            Queued (no worker)
          </ActionButton>
        ) : (
          <ActionButton
            ref={scanTriggerRef}
            data-scan-trigger="true"
            disabled={!canScan || connection.is_sample === true}
            disabledReason={
              connection.is_sample === true
                ? 'Sample dataset snapshots are pre-populated locally and do not run worker discovery.'
                : 'Scanning sources requires the Operator or Admin role.'
            }
            pending={isActiveJob || triggerDiscovery.isPending}
            pendingLabel="Scanning…"
            onClick={() => triggerDiscovery.mutate()}
            aria-label={`Scan for snapshots on ${connection.name}`}
            className="rounded-full px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0"
          >
            Scan for Snapshots
          </ActionButton>
        )}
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
        <div
          role="alert"
          className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
        >
          <span className="min-w-0 wrap-break-word">
            <strong className="font-semibold">Unable to check discovery scan status:</strong>{' '}
            {errorMessage(discoveryJobsQuery.error)}
          </span>
          <ActionButton
            tone="outlined-danger"
            pending={discoveryJobsQuery.isFetching}
            pendingLabel="Retrying…"
            onClick={() => void discoveryJobsQuery.refetch()}
            icon={<RefreshCw className="h-3 w-3" aria-hidden="true" />}
            className="rounded-full px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0"
          >
            Retry
          </ActionButton>
        </div>
      ) : (
        latestJob && (
          <DiscoveryStatusStrip
            job={latestJob}
            nowMs={nowMs}
            pendingTimedOut={pendingTimedOut}
            canScan={canScan}
            isTriggering={triggerDiscovery.isPending}
            isCancelling={cancelDiscovery.isPending}
            onRetry={() => triggerDiscovery.mutate()}
            onCancel={() => cancelDiscovery.mutate(latestJob.id)}
            scanTriggerRef={scanTriggerRef}
            headingRef={headingRef}
          />
        )
      )}
      <AsyncSection
        isLoading={snapshotsQuery.isLoading}
        error={snapshotsQuery.error}
        isEmpty={snapshots.length === 0}
        onRetry={() => void snapshotsQuery.refetch()}
        isRetrying={snapshotsQuery.isFetching}
        loadingLabel="Loading…"
        loadingClassName="py-3 text-xs"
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
                  onClick={() => onInspect({ connectionId: connection.id, snapshotId: snap.id })}
                  aria-label={`Inspect catalog of ${snap.snapshot_key}`}
                  className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold whitespace-nowrap max-w-full"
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
                    className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold whitespace-nowrap max-w-full"
                  >
                    Review Classifications
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </OutlinedButton>
                )}
              </div>
            </li>
          ))}
        </ul>
      </AsyncSection>
    </div>
  );
}
