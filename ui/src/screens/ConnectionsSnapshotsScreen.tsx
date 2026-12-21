import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Cloud,
  Database,
  GitBranch,
  HardDrive,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  X,
} from 'lucide-react';
import { apiCall, errorMessage } from '../api/client';
import {
  CONNECTIONS_HYDRATION_STALE_TIME_MS,
  useConnections,
  useConnectionsOverview,
  useCreateConnection,
  useCreateSink,
  useDeleteConnection,
  useDeleteSink,
  useDiscoveryJobs,
  useKeys,
  usePipelines,
  usePolicies,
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
import type {
  Connection,
  ConnectionTestResponse,
  DiscoveryJob,
  SecretRef,
  SinkRecord,
} from '../api/types';
import type { ScreenId } from '../components/AppShell';
import {
  ConnectionStructuredFields,
  SinkStructuredFields,
  TestResultBox,
  connectionToForm,
  emptyConnectionForm,
  emptySinkForm,
  sinkToForm,
  validateAndBuildConnectionPayload,
  validateAndBuildSinkPayload,
  type ConnectionFormState,
  type SinkFormState,
} from '../components/ConnectorFormFields';
import { CreateSecretDialog } from '../components/CreateSecretDialog';
import { AsyncSection } from '../components/AsyncSection';
import { DeleteResourceDialog } from '../components/DeleteResourceDialog';
import { EmptyState } from '../components/EmptyState';
import { PermissionNotice } from '../components/PermissionNotice';
import { ActionButton, OutlinedButton } from '../components/FormControls';
import { InlineDisclosure } from '../components/InlineDisclosure';
import type { SnapshotSelection } from '../components/SnapshotPicker';
import { StageHandoffBar } from '../components/StageHandoffBar';
import { useSession } from '../context/SessionContext';
import { formatShortHash } from '../lib/format';
import {
  computeOnboardingState,
  dismissOnboarding,
  isOnboardingDismissed,
  type OnboardingStepAction,
} from '../lib/onboarding';
import { formatRbacRequirement } from '../lib/rbacGuidance';
import type { AppRoute } from '../lib/router';

interface ConnectionsSnapshotsScreenProps {
  selectedConnectionId?: string | null;
  onInspectSnapshot: (selection: SnapshotSelection) => void;
  onSelectScreen?: (screen: ScreenId) => void;
  onNavigate?: (route: AppRoute) => boolean;
}

function configSummary(config: unknown): string {
  if (config === null || typeof config !== 'object') return '—';
  const entries = Object.entries(config as Record<string, unknown>);
  if (entries.length === 0) return '—';
  return entries
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' · ');
}

function formatSecretLabel(secretId: string, keysById: Map<string, SecretRef>): string {
  const key = keysById.get(secretId);
  return key ? `${key.name} (v${key.version})` : secretId;
}

export function ConnectionsSnapshotsScreen({
  selectedConnectionId = null,
  onInspectSnapshot,
  onSelectScreen,
  onNavigate,
}: ConnectionsSnapshotsScreenProps) {
  const { user, hasPermission } = useSession();
  // Mirrors the server's granular RBAC for /connections, /sinks, and /keys.
  const canRegister = hasPermission('connections:manage');
  const canReadKeys = hasPermission('keys:read');
  const canManageKeys = hasPermission('keys:manage');
  const canReadCatalog = hasPermission('catalog:read');
  const canAuthorPolicies = hasPermission('policies:author');
  const canManagePipelines = hasPermission('pipelines:manage');

  const overviewQuery = useConnectionsOverview();
  const connectionsQuery = useConnections({ enabled: overviewQuery.isSuccess });
  const sinksQuery = useSinks();
  const policiesQuery = usePolicies(canReadCatalog);
  const pipelinesQuery = usePipelines(canReadCatalog);
  const keysQuery = useKeys(canReadKeys);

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

  const connections = useMemo(
    () => connectionsQuery.data ?? overviewQuery.data?.map((entry) => entry.connection) ?? [],
    [connectionsQuery.data, overviewQuery.data],
  );
  const connectionsLoading = overviewQuery.isLoading;
  const connectionsError = overviewQuery.error ?? connectionsQuery.error;
  const connectionsFetching = overviewQuery.isFetching || connectionsQuery.isFetching;
  const refetchConnections = () =>
    void (overviewQuery.error ? overviewQuery.refetch() : connectionsQuery.refetch());
  const sinks = sinksQuery.data ?? [];
  const policies = policiesQuery.data ?? [];
  const pipelines = pipelinesQuery.data ?? [];

  // Reuse the exact per-connection snapshot query keys used by ConnectionSnapshots so we reflect
  // live discovery progress without duplicate network requests.
  const snapshotQueries = useQueries({
    queries: connections.map((conn) => ({
      queryKey: ['connections', conn.id, 'snapshots'] as const,
      staleTime: CONNECTIONS_HYDRATION_STALE_TIME_MS,
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        apiCall('get', '/connections/{id}/snapshots', {
          path: { id: conn.id },
          signal,
        }),
    })),
  });

  const snapshotsSectionRef = useRef<HTMLElement | null>(null);
  const [dismissedUserIds, setDismissedUserIds] = useState<ReadonlySet<string>>(() => new Set());
  const [dismissedAnonymous, setDismissedAnonymous] = useState(false);
  const userId = user?.id ?? null;
  const dismissedOnboarding = userId
    ? dismissedUserIds.has(userId) || isOnboardingDismissed(userId)
    : dismissedAnonymous;

  const hasConnections = connections.length > 0;
  const hasSinks = sinks.length > 0;
  const hasSnapshots = snapshotQueries.some((q) => (q.data?.length ?? 0) > 0);
  const hasPolicies = policies.length > 0;
  const hasPipelines = pipelines.length > 0;
  const snapshotsSettled = snapshotQueries.every((q) => !q.isLoading);

  const onboarding = useMemo(
    () =>
      computeOnboardingState({
        hasConnections,
        hasSinks,
        hasSnapshots,
        hasPolicies,
        hasPipelines,
        canManageConnections: canRegister,
        canAuthorPolicies,
        canManagePipelines,
      }),
    [
      canAuthorPolicies,
      canManagePipelines,
      canRegister,
      hasConnections,
      hasPipelines,
      hasPolicies,
      hasSinks,
      hasSnapshots,
    ],
  );

  const showOnboarding =
    !dismissedOnboarding &&
    overviewQuery.isSuccess &&
    sinksQuery.isSuccess &&
    policiesQuery.isSuccess &&
    pipelinesQuery.isSuccess &&
    snapshotsSettled &&
    !onboarding.isSetupComplete;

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
    for (const key of keysQuery.data ?? []) {
      map.set(key.id, key);
    }
    return map;
  }, [keysQuery.data]);

  // Add Source Connection form state
  const [showConnForm, setShowConnForm] = useState(false);
  const [addConnForm, setAddConnForm] = useState<ConnectionFormState>(() => emptyConnectionForm());
  const [addConnError, setAddConnError] = useState<string | null>(null);
  const [addConnProbe, setAddConnProbe] = useState<ConnectionTestResponse | null>(null);

  // Inline Edit Connection state
  const [editingConnId, setEditingConnId] = useState<string | null>(null);
  const [editConnForm, setEditConnForm] = useState<ConnectionFormState>(() =>
    emptyConnectionForm(),
  );
  const [editConnError, setEditConnError] = useState<string | null>(null);
  const [editConnProbe, setEditConnProbe] = useState<ConnectionTestResponse | null>(null);

  // Row-level probe results for connections
  const [connRowProbes, setConnRowProbes] = useState<Record<string, ConnectionTestResponse>>({});
  const [connRowProbeErrors, setConnRowProbeErrors] = useState<Record<string, string>>({});
  const [probingConnId, setProbingConnId] = useState<string | null>(null);

  // Add Target Sink form state
  const [showSinkForm, setShowSinkForm] = useState(false);
  const [addSinkForm, setAddSinkForm] = useState<SinkFormState>(() => emptySinkForm());
  const [addSinkError, setAddSinkError] = useState<string | null>(null);
  const [addSinkProbe, setAddSinkProbe] = useState<ConnectionTestResponse | null>(null);

  // Inline Edit Sink state
  const [editingSinkId, setEditingSinkId] = useState<string | null>(null);
  const [editSinkForm, setEditSinkForm] = useState<SinkFormState>(() => emptySinkForm());
  const [editSinkError, setEditSinkError] = useState<string | null>(null);
  const [editSinkProbe, setEditSinkProbe] = useState<ConnectionTestResponse | null>(null);

  // Row-level probe results for sinks
  const [sinkRowProbes, setSinkRowProbes] = useState<Record<string, ConnectionTestResponse>>({});
  const [sinkRowProbeErrors, setSinkRowProbeErrors] = useState<Record<string, string>>({});
  const [probingSinkId, setProbingSinkId] = useState<string | null>(null);

  // Delete confirmation dialog state
  const [deleteTarget, setDeleteTarget] = useState<
    | { kind: 'connection'; id: string; name: string }
    | { kind: 'sink'; id: string; name: string }
    | null
  >(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Shared inline "+ New Secret" dialog target
  const [secretDialogTarget, setSecretDialogTarget] = useState<
    'add-connection' | 'edit-connection' | 'add-sink' | 'edit-sink' | null
  >(null);

  const handleCreateConnection = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const built = validateAndBuildConnectionPayload(addConnForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setAddConnError(built.error);
      return;
    }
    setAddConnError(null);
    createConnection.mutate(
      {
        name: built.name,
        kind: built.kind,
        config: built.config,
        secret_id: built.secret_id,
      },
      {
        onSuccess: () => {
          setAddConnForm(emptyConnectionForm());
          setAddConnProbe(null);
          setShowConnForm(false);
        },
        onError: (err) => setAddConnError(errorMessage(err)),
      },
    );
  };

  const handleCreateConnectionWithoutLiveVerification = async () => {
    const built = validateAndBuildConnectionPayload(addConnForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setAddConnError(built.error);
      return;
    }
    setAddConnError(null);
    try {
      await createConnection.mutateAsync({
        name: built.name,
        kind: built.kind,
        config: built.config,
        secret_id: built.secret_id,
      });
      setAddConnForm(emptyConnectionForm());
      setAddConnProbe(null);
      setShowConnForm(false);
    } catch (err) {
      setAddConnError(errorMessage(err));
    }
  };

  const handleTestAddConnection = () => {
    const built = validateAndBuildConnectionPayload(addConnForm, {
      requireName: false,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setAddConnError(built.error);
      return;
    }
    setAddConnError(null);
    testConnection.mutate(
      {
        kind: built.kind,
        config: built.config,
        secret_id: built.secret_id,
      },
      {
        onSuccess: (res) => setAddConnProbe(res),
        onError: (err) => setAddConnError(errorMessage(err)),
      },
    );
  };

  const handleOpenEditConnection = (conn: Connection) => {
    if (editingConnId === conn.id) {
      setEditingConnId(null);
      setEditConnError(null);
      setEditConnProbe(null);
      return;
    }
    setEditingConnId(conn.id);
    setEditConnForm(connectionToForm(conn));
    setEditConnError(null);
    setEditConnProbe(null);
  };

  const handleTestEditConnection = () => {
    const built = validateAndBuildConnectionPayload(editConnForm, {
      requireName: false,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setEditConnError(built.error);
      return;
    }
    setEditConnError(null);
    testConnection.mutate(
      {
        kind: built.kind,
        config: built.config,
        secret_id: built.secret_id,
      },
      {
        onSuccess: (res) => setEditConnProbe(res),
        onError: (err) => setEditConnError(errorMessage(err)),
      },
    );
  };

  const handleSaveConnection = (event: FormEvent<HTMLFormElement>, connId: string) => {
    event.preventDefault();
    const built = validateAndBuildConnectionPayload(editConnForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setEditConnError(built.error);
      return;
    }
    setEditConnError(null);
    updateConnection.mutate(
      {
        id: connId,
        body: {
          name: built.name,
          kind: built.kind,
          config: built.config,
          secret_id: built.secret_id,
        },
      },
      {
        onSuccess: () => {
          setEditingConnId(null);
          setEditConnProbe(null);
        },
        onError: (err) => setEditConnError(errorMessage(err)),
      },
    );
  };

  const handleSaveConnectionWithoutLiveVerification = async (connId: string) => {
    const built = validateAndBuildConnectionPayload(editConnForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setEditConnError(built.error);
      return;
    }
    setEditConnError(null);
    try {
      await updateConnection.mutateAsync({
        id: connId,
        body: {
          name: built.name,
          kind: built.kind,
          config: built.config,
          secret_id: built.secret_id,
        },
      });
      setEditingConnId(null);
      setEditConnProbe(null);
    } catch (err) {
      setEditConnError(errorMessage(err));
    }
  };

  const handleTestConnectionRow = (connId: string) => {
    setProbingConnId(connId);
    setConnRowProbeErrors((prev) => {
      const next = { ...prev };
      delete next[connId];
      return next;
    });
    testConnectionById.mutate(connId, {
      onSuccess: (res) => {
        setConnRowProbes((prev) => ({ ...prev, [connId]: res }));
      },
      onError: (err) => {
        setConnRowProbeErrors((prev) => ({ ...prev, [connId]: errorMessage(err) }));
      },
      onSettled: () => {
        setProbingConnId((cur) => (cur === connId ? null : cur));
      },
    });
  };

  const handleCreateSink = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const built = validateAndBuildSinkPayload(addSinkForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setAddSinkError(built.error);
      return;
    }
    setAddSinkError(null);
    createSink.mutate(
      {
        name: built.name,
        kind: built.kind,
        config: built.config,
        object_store_url: built.object_store_url,
        secret_id: built.secret_id,
      },
      {
        onSuccess: () => {
          setAddSinkForm(emptySinkForm());
          setAddSinkProbe(null);
          setShowSinkForm(false);
        },
        onError: (err) => setAddSinkError(errorMessage(err)),
      },
    );
  };

  const handleCreateSinkWithoutLiveVerification = async () => {
    const built = validateAndBuildSinkPayload(addSinkForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setAddSinkError(built.error);
      return;
    }
    setAddSinkError(null);
    try {
      await createSink.mutateAsync({
        name: built.name,
        kind: built.kind,
        config: built.config,
        object_store_url: built.object_store_url,
        secret_id: built.secret_id,
      });
      setAddSinkForm(emptySinkForm());
      setAddSinkProbe(null);
      setShowSinkForm(false);
    } catch (err) {
      setAddSinkError(errorMessage(err));
    }
  };

  const handleTestAddSink = () => {
    const built = validateAndBuildSinkPayload(addSinkForm, {
      requireName: false,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setAddSinkError(built.error);
      return;
    }
    setAddSinkError(null);
    testSink.mutate(
      {
        kind: built.kind,
        config: built.config,
        object_store_url: built.object_store_url,
        secret_id: built.secret_id,
      },
      {
        onSuccess: (res) => setAddSinkProbe(res),
        onError: (err) => setAddSinkError(errorMessage(err)),
      },
    );
  };

  const handleOpenEditSink = (sink: SinkRecord) => {
    if (editingSinkId === sink.id) {
      setEditingSinkId(null);
      setEditSinkError(null);
      setEditSinkProbe(null);
      return;
    }
    setEditingSinkId(sink.id);
    setEditSinkForm(sinkToForm(sink));
    setEditSinkError(null);
    setEditSinkProbe(null);
  };

  const handleTestEditSink = () => {
    const built = validateAndBuildSinkPayload(editSinkForm, {
      requireName: false,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setEditSinkError(built.error);
      return;
    }
    setEditSinkError(null);
    testSink.mutate(
      {
        kind: built.kind,
        config: built.config,
        object_store_url: built.object_store_url,
        secret_id: built.secret_id,
      },
      {
        onSuccess: (res) => setEditSinkProbe(res),
        onError: (err) => setEditSinkError(errorMessage(err)),
      },
    );
  };

  const handleSaveSink = (event: FormEvent<HTMLFormElement>, sinkId: string) => {
    event.preventDefault();
    const built = validateAndBuildSinkPayload(editSinkForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setEditSinkError(built.error);
      return;
    }
    setEditSinkError(null);
    updateSink.mutate(
      {
        id: sinkId,
        body: {
          name: built.name,
          kind: built.kind,
          config: built.config,
          object_store_url: built.object_store_url,
          secret_id: built.secret_id,
        },
      },
      {
        onSuccess: () => {
          setEditingSinkId(null);
          setEditSinkProbe(null);
        },
        onError: (err) => setEditSinkError(errorMessage(err)),
      },
    );
  };

  const handleSaveSinkWithoutLiveVerification = async (sinkId: string) => {
    const built = validateAndBuildSinkPayload(editSinkForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setEditSinkError(built.error);
      return;
    }
    setEditSinkError(null);
    try {
      await updateSink.mutateAsync({
        id: sinkId,
        body: {
          name: built.name,
          kind: built.kind,
          config: built.config,
          object_store_url: built.object_store_url,
          secret_id: built.secret_id,
        },
      });
      setEditingSinkId(null);
      setEditSinkProbe(null);
    } catch (err) {
      setEditSinkError(errorMessage(err));
    }
  };

  const handleTestSinkRow = (sinkId: string) => {
    setProbingSinkId(sinkId);
    setSinkRowProbeErrors((prev) => {
      const next = { ...prev };
      delete next[sinkId];
      return next;
    });
    testSinkById.mutate(sinkId, {
      onSuccess: (res) => {
        setSinkRowProbes((prev) => ({ ...prev, [sinkId]: res }));
      },
      onError: (err) => {
        setSinkRowProbeErrors((prev) => ({ ...prev, [sinkId]: errorMessage(err) }));
      },
      onSettled: () => {
        setProbingSinkId((cur) => (cur === sinkId ? null : cur));
      },
    });
  };

  const handleConfirmDelete = () => {
    if (!deleteTarget) return;
    setDeleteError(null);
    if (deleteTarget.kind === 'connection') {
      deleteConnection.mutate(deleteTarget.id, {
        onSuccess: () => {
          if (editingConnId === deleteTarget.id) setEditingConnId(null);
          setDeleteTarget(null);
        },
        onError: (err) => setDeleteError(errorMessage(err)),
      });
    } else {
      deleteSink.mutate(deleteTarget.id, {
        onSuccess: () => {
          if (editingSinkId === deleteTarget.id) setEditingSinkId(null);
          setDeleteTarget(null);
        },
        onError: (err) => setDeleteError(errorMessage(err)),
      });
    }
  };

  const isDeleting = deleteConnection.isPending || deleteSink.isPending;

  const handleDismissOnboarding = () => {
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
      case 'add-source':
        setShowConnForm(true);
        break;
      case 'add-sink':
        setShowSinkForm(true);
        break;
      case 'jump-to-snapshots':
        handleJumpToSnapshotDiscovery();
        break;
      case 'open-catalog':
        openCatalog();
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

  return (
    <div className="space-y-6">
      <StageHandoffBar
        activeStage="connections"
        action={
          onNavigate || onSelectScreen ? { label: 'Open Catalog', onClick: openCatalog } : undefined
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
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-baseline gap-2.5">
              <h2 id="getting-started-heading" className="text-sm font-semibold text-slate-900">
                Getting Started
              </h2>
              <span className="text-xs text-slate-500">
                {onboarding.completedCount} of {onboarding.totalCount} complete
              </span>
            </div>
            <button
              type="button"
              aria-label="Dismiss Getting Started"
              onClick={handleDismissOnboarding}
              className="rounded-md p-1 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <ol className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-4">
            {onboarding.steps.map((step, index) => {
              const isActive = index === onboarding.activeIndex;
              const canRunAction =
                Boolean(step.action) &&
                ((step.action?.kind !== 'open-policy-editor' &&
                  step.action?.kind !== 'open-pipelines') ||
                  Boolean(onSelectScreen));
              return (
                <li
                  key={step.id}
                  className={
                    step.done
                      ? 'flex flex-col justify-between rounded-lg border border-emerald-200 bg-emerald-50/50 p-3.5'
                      : isActive
                        ? 'flex flex-col justify-between rounded-lg border border-indigo-300 bg-indigo-50/50 p-3.5'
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
                              : 'text-xs font-semibold text-slate-700'
                        }
                      >
                        {step.title}
                      </span>
                      {step.done ? (
                        <CheckCircle2
                          className="h-4 w-4 shrink-0 text-emerald-600"
                          aria-hidden="true"
                        />
                      ) : isActive ? (
                        <span
                          className="h-2 w-2 shrink-0 rounded-full bg-indigo-600"
                          aria-hidden="true"
                        />
                      ) : null}
                    </div>
                    <p
                      className={
                        isActive ? 'mt-1 text-xs text-slate-600' : 'mt-1 text-xs text-slate-500'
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
                  {isActive && step.action && canRunAction && (
                    <div className="mt-2.5">
                      <button
                        type="button"
                        onClick={() => handleOnboardingAction(step.action!)}
                        className="inline-flex items-center text-xs font-semibold text-indigo-800 underline underline-offset-2 hover:text-indigo-900"
                      >
                        {step.action.label}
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
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start">
        {/* Source Connections Card */}
        <section
          aria-labelledby="connections-heading"
          className="rounded-xl border border-slate-200 bg-white shadow-xs"
        >
          <InlineDisclosure
            open={showConnForm}
            onOpenChange={(next) => {
              setShowConnForm(next);
              if (!next) {
                setAddConnError(null);
                setAddConnProbe(null);
              }
            }}
          >
            {({ open, triggerProps, panelProps, toggle }) => (
              <>
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 sm:px-5 py-3.5 sm:py-4">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Cloud className="h-5 w-5 text-indigo-600 shrink-0" aria-hidden="true" />
                    <div className="min-w-0">
                      <h2
                        id="connections-heading"
                        className="text-base font-semibold text-slate-900"
                      >
                        Source Connections
                      </h2>
                      <p className="text-xs text-slate-500">
                        Backups and databases unbak reads from
                      </p>
                    </div>
                  </div>
                  <ActionButton
                    {...triggerProps}
                    disabled={!canRegister}
                    disabledReason="Registering source connections requires the Operator or Admin role."
                    onClick={toggle}
                    icon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
                    className="rounded-full px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0"
                  >
                    Add Source
                  </ActionButton>
                </div>

                {open && (
                  <div {...panelProps}>
                    <form
                      onSubmit={handleCreateConnection}
                      noValidate
                      className="border-b border-slate-200 bg-slate-50 px-5 py-4 space-y-3.5"
                      aria-label="Register source connection"
                    >
                      <ConnectionStructuredFields
                        idPrefix="add-conn"
                        value={addConnForm}
                        onChange={(next) => {
                          setAddConnForm(next);
                          setAddConnError(null);
                        }}
                        canReadKeys={canReadKeys}
                        canManageKeys={canManageKeys}
                        keys={keysQuery.data ?? []}
                        onCreateSecret={() => setSecretDialogTarget('add-connection')}
                      />
                      {addConnError && (
                        <div role="alert" className="text-xs text-rose-700">
                          {addConnError}
                        </div>
                      )}
                      {addConnProbe && (
                        <TestResultBox
                          result={addConnProbe}
                          onDismiss={() => setAddConnProbe(null)}
                          onRetry={handleTestAddConnection}
                          retrying={testConnection.isPending}
                          onSaveWithoutLiveVerification={() =>
                            void handleCreateConnectionWithoutLiveVerification()
                          }
                          savingWithoutLiveVerification={createConnection.isPending}
                        />
                      )}
                      <div className="flex flex-wrap justify-end gap-2">
                        <OutlinedButton
                          onClick={() => setShowConnForm(false)}
                          className="rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                        >
                          Cancel
                        </OutlinedButton>
                        <OutlinedButton
                          onClick={handleTestAddConnection}
                          disabled={testConnection.isPending || createConnection.isPending}
                          className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                        >
                          {testConnection.isPending && (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          )}
                          Test Connection
                        </OutlinedButton>
                        <ActionButton
                          type="submit"
                          disabled={testConnection.isPending}
                          pending={createConnection.isPending}
                          pendingLabel="Saving…"
                          className="rounded-full px-3.5 py-1.5 text-xs font-semibold"
                        >
                          Save Source Connection
                        </ActionButton>
                      </div>
                    </form>
                  </div>
                )}
              </>
            )}
          </InlineDisclosure>

          <div className="divide-y divide-slate-100">
            <AsyncSection
              isLoading={connectionsLoading}
              error={connectionsError}
              isEmpty={connections.length === 0}
              onRetry={refetchConnections}
              isRetrying={connectionsFetching}
              loadingLabel="Loading connections…"
              loadingClassName="px-5 py-6"
              errorTitle="Unable to load source connections."
              errorClassName="p-5"
              empty={
                <EmptyState
                  surface="plain"
                  icon={Cloud}
                  title="No source connections yet"
                  description={
                    canRegister
                      ? 'Connect a SQL Server backup or PostgreSQL database using structured fields and secret IDs.'
                      : 'No source connections have been registered yet.'
                  }
                  note={
                    !canRegister
                      ? formatRbacRequirement('connections:manage', 'register source connections')
                      : undefined
                  }
                  action={
                    canRegister
                      ? {
                          label: 'Register First Source',
                          onClick: () => setShowConnForm(true),
                          variant: 'primary',
                        }
                      : undefined
                  }
                />
              }
            >
              {connections.map((conn) => {
                const isSelected = selectedConnectionId === conn.id;
                const isEditing = editingConnId === conn.id;
                const isProbingRow = probingConnId === conn.id;
                const rowProbe = connRowProbes[conn.id];
                const rowProbeError = connRowProbeErrors[conn.id];

                return (
                  <div
                    key={conn.id}
                    data-selected={isSelected ? 'true' : undefined}
                    className={`px-5 py-3.5 transition-colors ${
                      isSelected ? 'bg-indigo-50/60 ring-2 ring-inset ring-indigo-500/70' : ''
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <HardDrive
                            className="h-4 w-4 text-slate-400 shrink-0"
                            aria-hidden="true"
                          />
                          <span className="text-sm font-semibold text-slate-900">{conn.name}</span>
                          <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-mono text-slate-600">
                            {conn.kind}
                          </span>
                        </div>
                        <div className="mt-1 text-xs font-mono text-slate-600 truncate">
                          {configSummary(conn.config)}
                        </div>
                        {conn.secret_id && (
                          <div className="mt-1 text-xs text-slate-500">
                            Secret:{' '}
                            <span className="font-mono">
                              {formatSecretLabel(conn.secret_id, keysById)}
                            </span>
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <OutlinedButton
                          disabled={!canRegister || isProbingRow}
                          disabledReason={
                            !canRegister
                              ? 'Testing source connections requires the Operator or Admin role.'
                              : undefined
                          }
                          onClick={() => handleTestConnectionRow(conn.id)}
                          aria-label={`Test ${conn.name}`}
                          className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium"
                        >
                          {isProbingRow && (
                            <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                          )}
                          Test
                        </OutlinedButton>
                        <OutlinedButton
                          disabled={!canRegister}
                          disabledReason="Editing source connections requires the Operator or Admin role."
                          onClick={() => handleOpenEditConnection(conn)}
                          aria-label={`Edit ${conn.name}`}
                          aria-expanded={isEditing}
                          className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                            isEditing ? 'border-indigo-600 bg-indigo-50 text-indigo-700' : ''
                          }`}
                        >
                          Edit
                        </OutlinedButton>
                        <OutlinedButton
                          tone="danger"
                          disabled={!canRegister}
                          disabledReason="Deleting source connections requires the Operator or Admin role."
                          onClick={() => {
                            setDeleteError(null);
                            setDeleteTarget({ kind: 'connection', id: conn.id, name: conn.name });
                          }}
                          aria-label={`Delete ${conn.name}`}
                          className="inline-flex items-center justify-center rounded-md p-1.5"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </OutlinedButton>
                      </div>
                    </div>

                    {rowProbeError && (
                      <div role="alert" className="mt-2.5 text-xs text-rose-700">
                        {rowProbeError}
                      </div>
                    )}

                    {rowProbe && !isEditing && (
                      <div className="mt-3">
                        <TestResultBox
                          result={rowProbe}
                          onDismiss={() =>
                            setConnRowProbes((prev) => {
                              const next = { ...prev };
                              delete next[conn.id];
                              return next;
                            })
                          }
                          onRetry={() => handleTestConnectionRow(conn.id)}
                          retrying={isProbingRow}
                        />
                      </div>
                    )}

                    {isEditing && (
                      <form
                        onSubmit={(e) => handleSaveConnection(e, conn.id)}
                        noValidate
                        aria-label={`Edit source connection ${conn.name}`}
                        className="mt-3.5 rounded-lg border border-slate-200 bg-slate-50/80 p-4 space-y-3.5"
                      >
                        <ConnectionStructuredFields
                          idPrefix={`edit-conn-${conn.id}`}
                          value={editConnForm}
                          onChange={(next) => {
                            setEditConnForm(next);
                            setEditConnError(null);
                          }}
                          canReadKeys={canReadKeys}
                          canManageKeys={canManageKeys}
                          keys={keysQuery.data ?? []}
                          onCreateSecret={() => setSecretDialogTarget('edit-connection')}
                        />
                        {editConnError && (
                          <div role="alert" className="text-xs text-rose-700">
                            {editConnError}
                          </div>
                        )}
                        {editConnProbe && (
                          <TestResultBox
                            result={editConnProbe}
                            onDismiss={() => setEditConnProbe(null)}
                            onRetry={handleTestEditConnection}
                            retrying={testConnection.isPending}
                            onSaveWithoutLiveVerification={() =>
                              void handleSaveConnectionWithoutLiveVerification(conn.id)
                            }
                            savingWithoutLiveVerification={updateConnection.isPending}
                          />
                        )}
                        <div className="flex flex-wrap justify-end gap-2 pt-1">
                          <OutlinedButton
                            onClick={() => {
                              setEditingConnId(null);
                              setEditConnError(null);
                              setEditConnProbe(null);
                            }}
                            disabled={testConnection.isPending || updateConnection.isPending}
                            className="rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                          >
                            Cancel
                          </OutlinedButton>
                          <OutlinedButton
                            onClick={handleTestEditConnection}
                            disabled={testConnection.isPending || updateConnection.isPending}
                            className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                          >
                            {testConnection.isPending && (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                            )}
                            Test Connection
                          </OutlinedButton>
                          <ActionButton
                            type="submit"
                            disabled={testConnection.isPending}
                            pending={updateConnection.isPending}
                            pendingLabel="Saving…"
                            className="rounded-full px-3.5 py-1.5 text-xs font-semibold"
                          >
                            Save Changes
                          </ActionButton>
                        </div>
                      </form>
                    )}
                  </div>
                );
              })}
            </AsyncSection>
          </div>
        </section>

        {/* Target Sinks Card */}
        <section
          aria-labelledby="sinks-heading"
          className="rounded-xl border border-slate-200 bg-white shadow-xs"
        >
          <InlineDisclosure
            open={showSinkForm}
            onOpenChange={(next) => {
              setShowSinkForm(next);
              if (!next) {
                setAddSinkError(null);
                setAddSinkProbe(null);
              }
            }}
          >
            {({ open, triggerProps, panelProps, toggle }) => (
              <>
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 sm:px-5 py-3.5 sm:py-4">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Server className="h-5 w-5 text-indigo-600 shrink-0" aria-hidden="true" />
                    <div className="min-w-0">
                      <h2 id="sinks-heading" className="text-base font-semibold text-slate-900">
                        Target Sinks
                      </h2>
                      <p className="text-xs text-slate-500">
                        ClickHouse and Apache Iceberg destinations
                      </p>
                    </div>
                  </div>
                  <ActionButton
                    {...triggerProps}
                    disabled={!canRegister}
                    disabledReason="Registering target sinks requires the Operator or Admin role."
                    onClick={toggle}
                    icon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
                    className="rounded-full px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0"
                  >
                    Add Sink
                  </ActionButton>
                </div>

                {open && (
                  <div {...panelProps}>
                    <form
                      onSubmit={handleCreateSink}
                      noValidate
                      className="border-b border-slate-200 bg-slate-50 px-5 py-4 space-y-3.5"
                      aria-label="Register target sink"
                    >
                      <SinkStructuredFields
                        idPrefix="add-sink"
                        value={addSinkForm}
                        onChange={(next) => {
                          setAddSinkForm(next);
                          setAddSinkError(null);
                        }}
                        canReadKeys={canReadKeys}
                        canManageKeys={canManageKeys}
                        keys={keysQuery.data ?? []}
                        onCreateSecret={() => setSecretDialogTarget('add-sink')}
                      />
                      {addSinkError && (
                        <div role="alert" className="text-xs text-rose-700">
                          {addSinkError}
                        </div>
                      )}
                      {addSinkProbe && (
                        <TestResultBox
                          result={addSinkProbe}
                          onDismiss={() => setAddSinkProbe(null)}
                          onRetry={handleTestAddSink}
                          retrying={testSink.isPending}
                          onSaveWithoutLiveVerification={() =>
                            void handleCreateSinkWithoutLiveVerification()
                          }
                          savingWithoutLiveVerification={createSink.isPending}
                        />
                      )}
                      <div className="flex flex-wrap justify-end gap-2">
                        <OutlinedButton
                          onClick={() => setShowSinkForm(false)}
                          className="rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                        >
                          Cancel
                        </OutlinedButton>
                        <OutlinedButton
                          onClick={handleTestAddSink}
                          disabled={testSink.isPending || createSink.isPending}
                          className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                        >
                          {testSink.isPending && (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          )}
                          Test Sink
                        </OutlinedButton>
                        <ActionButton
                          type="submit"
                          disabled={testSink.isPending}
                          pending={createSink.isPending}
                          pendingLabel="Saving…"
                          className="rounded-full px-3.5 py-1.5 text-xs font-semibold"
                        >
                          Save Sink
                        </ActionButton>
                      </div>
                    </form>
                  </div>
                )}
              </>
            )}
          </InlineDisclosure>

          <div className="divide-y divide-slate-100">
            <AsyncSection
              isLoading={sinksQuery.isLoading}
              error={sinksQuery.error}
              isEmpty={sinks.length === 0}
              onRetry={() => void sinksQuery.refetch()}
              isRetrying={sinksQuery.isFetching}
              loadingLabel="Loading sinks…"
              loadingClassName="px-5 py-6"
              errorTitle="Unable to load target sinks."
              errorClassName="p-5"
              empty={
                <EmptyState
                  surface="plain"
                  icon={Server}
                  title="No target sinks yet"
                  description={
                    canRegister
                      ? 'Add a ClickHouse or Apache Iceberg destination for transformed outputs.'
                      : 'No target sinks have been configured yet.'
                  }
                  note={
                    !canRegister
                      ? formatRbacRequirement('connections:manage', 'register target sinks')
                      : undefined
                  }
                  action={
                    canRegister
                      ? {
                          label: 'Register Target Sink',
                          onClick: () => setShowSinkForm(true),
                          variant: 'outlined',
                        }
                      : undefined
                  }
                />
              }
            >
              {sinks.map((sink) => {
                const isEditing = editingSinkId === sink.id;
                const isProbingRow = probingSinkId === sink.id;
                const rowProbe = sinkRowProbes[sink.id];
                const rowProbeError = sinkRowProbeErrors[sink.id];

                return (
                  <div key={sink.id} className="px-5 py-3.5">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <Layers className="h-4 w-4 text-slate-400 shrink-0" aria-hidden="true" />
                          <span className="text-sm font-semibold text-slate-900">{sink.name}</span>
                          <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[11px] font-mono text-indigo-700">
                            {sink.kind}
                          </span>
                        </div>
                        {sink.object_store_url && (
                          <div className="mt-1 text-xs font-mono text-slate-600 truncate">
                            {sink.object_store_url}
                          </div>
                        )}
                        <div className="mt-1 text-xs font-mono text-slate-500 truncate">
                          {configSummary(sink.config)}
                        </div>
                        {sink.secret_id && (
                          <div className="mt-1 text-xs text-slate-500">
                            Secret:{' '}
                            <span className="font-mono">
                              {formatSecretLabel(sink.secret_id, keysById)}
                            </span>
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <OutlinedButton
                          disabled={!canRegister || isProbingRow}
                          disabledReason={
                            !canRegister
                              ? 'Testing target sinks requires the Operator or Admin role.'
                              : undefined
                          }
                          onClick={() => handleTestSinkRow(sink.id)}
                          aria-label={`Test ${sink.name}`}
                          className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium"
                        >
                          {isProbingRow && (
                            <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                          )}
                          Test
                        </OutlinedButton>
                        <OutlinedButton
                          disabled={!canRegister}
                          disabledReason="Editing target sinks requires the Operator or Admin role."
                          onClick={() => handleOpenEditSink(sink)}
                          aria-label={`Edit ${sink.name}`}
                          aria-expanded={isEditing}
                          className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                            isEditing ? 'border-indigo-600 bg-indigo-50 text-indigo-700' : ''
                          }`}
                        >
                          Edit
                        </OutlinedButton>
                        <OutlinedButton
                          tone="danger"
                          disabled={!canRegister}
                          disabledReason="Deleting target sinks requires the Operator or Admin role."
                          onClick={() => {
                            setDeleteError(null);
                            setDeleteTarget({ kind: 'sink', id: sink.id, name: sink.name });
                          }}
                          aria-label={`Delete ${sink.name}`}
                          className="inline-flex items-center justify-center rounded-md p-1.5"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </OutlinedButton>
                      </div>
                    </div>

                    {rowProbeError && (
                      <div role="alert" className="mt-2.5 text-xs text-rose-700">
                        {rowProbeError}
                      </div>
                    )}

                    {rowProbe && !isEditing && (
                      <div className="mt-3">
                        <TestResultBox
                          result={rowProbe}
                          onDismiss={() =>
                            setSinkRowProbes((prev) => {
                              const next = { ...prev };
                              delete next[sink.id];
                              return next;
                            })
                          }
                          onRetry={() => handleTestSinkRow(sink.id)}
                          retrying={isProbingRow}
                        />
                      </div>
                    )}

                    {isEditing && (
                      <form
                        onSubmit={(e) => handleSaveSink(e, sink.id)}
                        noValidate
                        aria-label={`Edit target sink ${sink.name}`}
                        className="mt-3.5 rounded-lg border border-slate-200 bg-slate-50/80 p-4 space-y-3.5"
                      >
                        <SinkStructuredFields
                          idPrefix={`edit-sink-${sink.id}`}
                          value={editSinkForm}
                          onChange={(next) => {
                            setEditSinkForm(next);
                            setEditSinkError(null);
                          }}
                          canReadKeys={canReadKeys}
                          canManageKeys={canManageKeys}
                          keys={keysQuery.data ?? []}
                          onCreateSecret={() => setSecretDialogTarget('edit-sink')}
                        />
                        {editSinkError && (
                          <div role="alert" className="text-xs text-rose-700">
                            {editSinkError}
                          </div>
                        )}
                        {editSinkProbe && (
                          <TestResultBox
                            result={editSinkProbe}
                            onDismiss={() => setEditSinkProbe(null)}
                            onRetry={handleTestEditSink}
                            retrying={testSink.isPending}
                            onSaveWithoutLiveVerification={() =>
                              void handleSaveSinkWithoutLiveVerification(sink.id)
                            }
                            savingWithoutLiveVerification={updateSink.isPending}
                          />
                        )}
                        <div className="flex flex-wrap justify-end gap-2 pt-1">
                          <OutlinedButton
                            onClick={() => {
                              setEditingSinkId(null);
                              setEditSinkError(null);
                              setEditSinkProbe(null);
                            }}
                            disabled={testSink.isPending || updateSink.isPending}
                            className="rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                          >
                            Cancel
                          </OutlinedButton>
                          <OutlinedButton
                            onClick={handleTestEditSink}
                            disabled={testSink.isPending || updateSink.isPending}
                            className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                          >
                            {testSink.isPending && (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                            )}
                            Test Sink
                          </OutlinedButton>
                          <ActionButton
                            type="submit"
                            disabled={testSink.isPending}
                            pending={updateSink.isPending}
                            pendingLabel="Saving…"
                            className="rounded-full px-3.5 py-1.5 text-xs font-semibold"
                          >
                            Save Changes
                          </ActionButton>
                        </div>
                      </form>
                    )}
                  </div>
                );
              })}
            </AsyncSection>
          </div>
        </section>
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
        defaultPurpose="connection_credential"
        title="New Credential Secret"
        onClose={() => setSecretDialogTarget(null)}
        onCreated={(created) => {
          if (secretDialogTarget === 'add-connection') {
            setAddConnForm((prev) => ({ ...prev, secretId: created.id }));
          } else if (secretDialogTarget === 'edit-connection') {
            setEditConnForm((prev) => ({ ...prev, secretId: created.id }));
          } else if (secretDialogTarget === 'add-sink') {
            setAddSinkForm((prev) => ({ ...prev, secretId: created.id }));
          } else if (secretDialogTarget === 'edit-sink') {
            setEditSinkForm((prev) => ({ ...prev, secretId: created.id }));
          }
          setSecretDialogTarget(null);
        }}
      />
    </div>
  );
}

const WORKER_PENDING_TIMEOUT_MS = 15_000;

function formatRelativeTime(iso: string): string {
  const diffMs = Date.now() - Date.parse(iso);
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
  pendingTimedOut,
  canScan,
  isTriggering,
  onRetry,
}: {
  job: DiscoveryJob;
  pendingTimedOut: boolean;
  canScan: boolean;
  isTriggering: boolean;
  onRetry: () => void;
}) {
  const isFailed = job.status === 'failed';

  let statusClassName: string | undefined;
  let statusContent: ReactNode = null;

  if (job.status === 'pending') {
    if (pendingTimedOut) {
      statusClassName =
        'mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900';
      statusContent = (
        <>
          <span className="inline-flex items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden="true" />
            <span>
              No active <code className="font-mono font-semibold">unbak-worker</code> has picked up
              this scan yet. Start <code className="font-mono font-semibold">unbak-worker</code>{' '}
              against this server to run discovery.
            </span>
          </span>
          <span className="text-amber-700 whitespace-nowrap">
            Queued {formatRelativeTime(job.created_at)}
          </span>
        </>
      );
    } else {
      statusClassName =
        'mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-700';
      statusContent = (
        <>
          <span className="inline-flex items-center gap-2">
            <Loader2
              className="h-3.5 w-3.5 animate-spin text-indigo-600 shrink-0"
              aria-hidden="true"
            />
            <span>Discovery scan queued — waiting for an active unbak-worker…</span>
          </span>
          <span className="text-slate-500 whitespace-nowrap">
            {formatRelativeTime(job.created_at)}
          </span>
        </>
      );
    }
  } else if (job.status === 'leased') {
    statusClassName =
      'mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-xs text-indigo-900';
    statusContent = (
      <>
        <span className="inline-flex items-center gap-2">
          <Loader2
            className="h-3.5 w-3.5 animate-spin text-indigo-600 shrink-0"
            aria-hidden="true"
          />
          <span>
            Scanning source via{' '}
            <span className="font-mono font-semibold">{job.lease_owner ?? 'worker'}</span>…
          </span>
        </span>
        <span className="text-indigo-700 whitespace-nowrap">
          {formatRelativeTime(job.started_at ?? job.created_at)}
        </span>
      </>
    );
  } else if (!isFailed) {
    statusClassName =
      'mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50/80 px-3 py-2 text-xs text-emerald-900';
    statusContent = (
      <>
        <span>
          Last scan completed by{' '}
          <span className="font-mono font-medium">{job.lease_owner ?? 'worker'}</span> ·{' '}
          {job.tables_discovered} {job.tables_discovered === 1 ? 'table' : 'tables'} discovered ·{' '}
          {job.suggestions_registered} classification{' '}
          {job.suggestions_registered === 1 ? 'suggestion' : 'suggestions'} ready
        </span>
        <span className="text-emerald-700 whitespace-nowrap">
          {formatRelativeTime(job.finished_at ?? job.created_at)}
        </span>
      </>
    );
  }

  return (
    <>
      <div role="status" aria-live="polite" aria-atomic="true" className={statusClassName}>
        {statusContent}
      </div>
      {isFailed && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
          <span role="alert" className="min-w-0 break-words">
            <strong className="font-semibold">Discovery scan failed:</strong>{' '}
            {job.error_detail ?? 'Worker reported an error while scanning this source.'}
          </span>
          {canScan && (
            <ActionButton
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
    </>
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

  const snapshots = useMemo(
    () =>
      [...(snapshotsQuery.data ?? [])].sort((a, b) =>
        a.discovered_at.localeCompare(b.discovered_at),
      ),
    [snapshotsQuery.data],
  );
  const latestJob = discoveryJobsQuery.data?.[0];
  const isActiveJob = latestJob?.status === 'pending' || latestJob?.status === 'leased';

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

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (latestJob?.status !== 'pending') return;
    const createdMs = Date.parse(latestJob.created_at);
    const elapsed = Number.isNaN(createdMs) ? 0 : Date.now() - createdMs;
    const remaining = Math.max(0, WORKER_PENDING_TIMEOUT_MS - elapsed);
    const timer = window.setTimeout(() => {
      setNowMs(Date.now());
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [latestJob?.created_at, latestJob?.id, latestJob?.status]);

  const pendingTimedOut =
    latestJob?.status === 'pending' &&
    !Number.isNaN(Date.parse(latestJob.created_at)) &&
    nowMs - Date.parse(latestJob.created_at) >= WORKER_PENDING_TIMEOUT_MS;

  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <div className="flex items-center gap-2 min-w-0">
          <Database className="h-4 w-4 text-indigo-600 shrink-0" aria-hidden="true" />
          <h3 className="text-sm font-semibold text-slate-900">{connection.name}</h3>
          <span className="text-xs text-slate-500">
            ({snapshots.length} snapshot{snapshots.length === 1 ? '' : 's'})
          </span>
        </div>
        <ActionButton
          data-scan-trigger="true"
          disabled={!canScan}
          disabledReason="Scanning sources requires the Operator or Admin role."
          pending={isActiveJob || triggerDiscovery.isPending}
          pendingLabel="Scanning…"
          onClick={() => triggerDiscovery.mutate()}
          aria-label={`Scan for snapshots on ${connection.name}`}
          className="rounded-full px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0"
        >
          Scan for Snapshots
        </ActionButton>
      </div>
      {triggerDiscovery.error && (
        <div role="alert" className="mb-3 text-xs text-rose-700">
          {errorMessage(triggerDiscovery.error)}
        </div>
      )}
      {latestJob && (
        <DiscoveryStatusStrip
          job={latestJob}
          pendingTimedOut={pendingTimedOut}
          canScan={canScan}
          isTriggering={triggerDiscovery.isPending}
          onRetry={() => triggerDiscovery.mutate()}
        />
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
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <OutlinedButton
                  onClick={() => onInspect({ connectionId: connection.id, snapshotId: snap.id })}
                  aria-label={`Inspect catalog of ${snap.snapshot_key}`}
                  className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0"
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
                    className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0"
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
