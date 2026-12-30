import {
  Fragment,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type SubmitEvent,
} from 'react';
import {
  ArrowRight,
  Check,
  ChevronRight,
  CircleCheck,
  CircleExclamationPoint,
  Clock,
  Copy,
  Database,
  LoaderCircle,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash,
  TriangleExclamationPoint,
} from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { apiCall, errorMessage } from '../api/client';
import {
  latestSnapshot,
  useCatalog,
  useClassifications,
  useConnections,
  useCreateConnection,
  useCreatePipeline,
  useCreatePolicy,
  useCreateSink,
  useCredentialKeys,
  useDiscoveryJobs,
  useKeys,
  usePipelines,
  usePolicies,
  usePolicyDecision,
  usePolicyVersion,
  usePolicyVersionSummaries,
  useReviewClassifications,
  useSiblingPolicyTables,
  useSinks,
  useSnapshots,
  useSubmitPolicyVersion,
  useTestConnection,
  useTestSink,
  useTriggerDiscovery,
} from '../api/hooks';
import type {
  ConnectionTestResponse,
  DriftPolicy,
  Pipeline,
  PipelineScheduleEntryInput,
  Policy,
  PolicyEnvironment,
  PolicyVersionSummary,
  TargetMode,
} from '../api/types';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useRealtimeConnectionState } from '../context/RealtimeContext';
import { useSession } from '../context/SessionContext';
import {
  DEFAULT_PRESET_CRON,
  getTimeZoneOptions,
  SCHEDULE_INTERVAL_PRESETS,
  validateCronExpression,
} from '../lib/cron';
import {
  defaultNamespaceModeForSink,
  sinkDefaultNamespace,
  sinkKindFromRecord,
  validateDestinationNamingDraft,
  type DestinationNamingDraft,
  type SourceTableRef,
} from '../lib/destinationNaming';
import {
  applyWizardStateTransition,
  buildDenyByDefaultPolicyDefinition,
  clearWizardState,
  getEligibleCatalogTables,
  isTableEligibleForPolicyDraft,
  isValidPolicyDraftDefinition,
  resolveInitialWizardState,
  saveWizardState,
  stepNumberToParam,
  suggestPipelineName,
  tableKey,
  WIZARD_STEPS,
  type PipelineWizardPersistedState,
  type PipelineWizardRouteParams,
  type WizardStepNumber,
} from '../lib/pipelineSetupWizard';
import { inferDefaultConnectionCredentialFormat } from '../lib/connectionCredentialFormat';
import {
  creatableConnectorSecretPurposes,
  emptyConnectionForm,
  emptySinkForm,
  validateAndBuildConnectionPayload,
  validateAndBuildSinkPayload,
  type ConnectionFieldErrors,
  type ConnectionFormState,
  type SinkFieldErrors,
  type SinkFormState,
} from '../lib/connectorFormState';
import type { RegisterDirtyGuard, RequestNavigation } from '../lib/dirtyGuard';
import { lazyWithRetry, type ResettableLazyHandle } from '../lib/lazyWithRetry';
import { formatRbacRequirement } from '../lib/rbacGuidance';
import { buildAbsoluteRouteUrl, type AppRoute, type PipelineWizardStepParam } from '../lib/router';
import { useCopyFeedback } from '../lib/useCopyFeedback';
import { useDismissFocusRestore, useListRemovalFocus } from '../lib/useDismissFocusRestore';
import { AsyncSection } from './AsyncSection';
import { DialogErrorBoundary } from './DialogErrorBoundary';
import { ErrorBoundary } from './ErrorBoundary';
import {
  ActionButton,
  Checkbox,
  CheckboxGroup,
  FormErrorSummary,
  FormField,
  Heading,
  OutlinedButton,
  Select,
  TextInput,
} from './FormControls';
import { LazyModalLoadingFallback } from './LazyModalLoadingFallback';
import { LiveStatusRegion, LoadingStatus } from './LiveStatusRegion';
import { PermissionNotice } from './PermissionNotice';
import { QueryErrorBanner } from './QueryErrorBanner';
import { ScrollableRegion } from './ScrollableRegion';
import { ClassificationBadge } from './StatusBadge';
import { TestResultBox } from './TestResultBox';

const ConnectionStructuredFields = lazyWithRetry(
  () =>
    import('./ConnectorFormFields').then((m) => ({
      default: m.ConnectionStructuredFields,
    })),
  { id: 'wizard-connection-structured-fields' },
);

const SinkStructuredFields = lazyWithRetry(
  () =>
    import('./ConnectorFormFields').then((m) => ({
      default: m.SinkStructuredFields,
    })),
  { id: 'wizard-sink-structured-fields' },
);

const DestinationNamingSection = lazyWithRetry(
  () =>
    import('./DestinationNamingSection').then((m) => ({
      default: m.DestinationNamingSection,
    })),
  { id: 'wizard-destination-naming-section' },
);

const CreateSecretDialog = lazyWithRetry(
  () =>
    import('./CreateSecretDialog').then((m) => ({
      default: m.CreateSecretDialog,
    })),
  { id: 'wizard-create-secret-dialog' },
);

type WizardSecretDialogTarget = 'source' | 'source-ssh' | 'source-tls' | 'sink' | 'sink-ssh';

function LazyWizardFormFields({
  loader,
  title,
  loadingLabel,
  children,
}: {
  loader: ResettableLazyHandle;
  title: string;
  loadingLabel: string;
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
      headingLevel="h4"
      title={title}
      chunkDescription="This section could not be loaded after a brief network interruption. Your wizard progress is still intact."
      description="Something went wrong while displaying this section. Your wizard progress is still intact."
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

function handleRadioGroupKeyDown<T>(
  e: KeyboardEvent<HTMLButtonElement>,
  items: readonly T[],
  currentIndex: number,
  onSelect: (item: T) => void,
): void {
  if (items.length === 0) return;
  let nextIndex: number | null = null;
  if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
    nextIndex = (currentIndex + 1) % items.length;
  } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
    nextIndex = (currentIndex - 1 + items.length) % items.length;
  } else if (e.key === 'Home') {
    nextIndex = 0;
  } else if (e.key === 'End') {
    nextIndex = items.length - 1;
  }
  if (nextIndex === null) return;
  e.preventDefault();
  const nextItem = items[nextIndex];
  if (nextItem !== undefined) {
    onSelect(nextItem);
  }
  const group = e.currentTarget.closest('[role="radiogroup"]');
  const radios = group?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
  radios?.[nextIndex]?.focus();
}

export interface PipelineWizardParamsUpdate {
  step?: PipelineWizardStepParam | null;
  connectionId?: string | null;
  snapshotId?: string | null;
  sinkId?: string | null;
  policyId?: string | null;
  version?: string | null;
}

export interface GuidedPipelineSetupWizardProps {
  routeParams: PipelineWizardRouteParams;
  hasApprover: boolean | undefined;
  onUpdateRouteParams?: (patch: PipelineWizardParamsUpdate) => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onRequestNavigation?: RequestNavigation;
  onNavigate?: (route: AppRoute) => void;
  onExit: () => void;
  onCreated: (pipeline: Pipeline) => void;
}

interface WizardScheduleRow {
  id: string;
  label: string;
  mode: 'manual' | 'scheduled';
  cron: string;
  timezone: string;
  enabled: boolean;
}

const DRIFT_POLICY_OPTIONS: readonly { value: DriftPolicy; label: string }[] = [
  { value: 'warn', label: 'Warn only' },
  { value: 'block_breaking', label: 'Block breaking changes' },
  { value: 'block_all', label: 'Block all schema changes' },
];

const EMPTY_TABLES: readonly SourceTableRef[] = [];

function formatPolicyStateLabel(state: PolicyVersionSummary['state'] | null): string {
  switch (state) {
    case 'approved':
      return 'Approved';
    case 'in_review':
      return 'Pending four-eyes approval';
    case 'draft':
      return 'Draft';
    case 'rejected':
      return 'Rejected';
    case 'retired':
      return 'Retired';
    default:
      return 'Not submitted';
  }
}

function policyStateToneClass(state: PolicyVersionSummary['state'] | null): string {
  switch (state) {
    case 'approved':
      return 'text-emerald-700';
    case 'in_review':
      return 'text-amber-700';
    case 'rejected':
      return 'text-rose-700';
    default:
      return 'text-slate-600';
  }
}

export function GuidedPipelineSetupWizard({
  routeParams,
  hasApprover,
  onUpdateRouteParams,
  onRegisterDirtyGuard,
  onRequestNavigation,
  onNavigate,
  onExit,
  onCreated,
}: GuidedPipelineSetupWizardProps) {
  const { user, hasPermission } = useSession();
  const userId = user?.id ?? null;
  const queryClient = useQueryClient();
  const announce = useLiveAnnounce();
  const realtimeState = useRealtimeConnectionState();

  const canReadCatalog = hasPermission('catalog:read');
  const canManageConnections = hasPermission('connections:manage');
  const canReviewClassifications = hasPermission('classifications:review');
  const canAuthorPolicies = hasPermission('policies:author');
  const canApprovePolicies = hasPermission('policies:approve');
  const canManagePipelines = hasPermission('pipelines:manage');
  const canManageUsers = hasPermission('users:manage');
  const canReadKeys = hasPermission('keys:read');
  const canReadCredentialKeys = canManageConnections || canReadKeys;
  const canManageKeys = hasPermission('keys:manage');

  const [wizardState, setWizardState] = useState<PipelineWizardPersistedState>(() =>
    resolveInitialWizardState(userId, routeParams),
  );

  const stepHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const prevStepRef = useRef<WizardStepNumber>(wizardState.activeStep);
  useEffect(() => {
    if (prevStepRef.current !== wizardState.activeStep) {
      prevStepRef.current = wizardState.activeStep;
      stepHeadingRef.current?.focus();
    }
  }, [wizardState.activeStep]);

  // Persist wizard state to sessionStorage and sync URL query params after commit.
  const lastSyncedUrlKeyRef = useRef<string | null>(null);
  useEffect(() => {
    saveWizardState(userId, wizardState);
    if (!onUpdateRouteParams) return;
    const stepParam = stepNumberToParam(wizardState.activeStep);
    const versionParam =
      wizardState.policyVersion !== null ? String(wizardState.policyVersion) : null;
    const key = [
      stepParam,
      wizardState.connectionId ?? '',
      wizardState.snapshotId ?? '',
      wizardState.sinkId ?? '',
      wizardState.policyId ?? '',
      versionParam ?? '',
    ].join('|');
    if (lastSyncedUrlKeyRef.current === null) {
      lastSyncedUrlKeyRef.current = key;
      return;
    }
    if (lastSyncedUrlKeyRef.current === key) return;
    lastSyncedUrlKeyRef.current = key;
    onUpdateRouteParams({
      step: stepParam,
      connectionId: wizardState.connectionId,
      snapshotId: wizardState.snapshotId,
      sinkId: wizardState.sinkId,
      policyId: wizardState.policyId,
      version: versionParam,
    });
  }, [userId, wizardState, onUpdateRouteParams]);

  // Core workspace queries (gated on catalog:read to avoid 403s for restricted roles)
  const connectionsQuery = useConnections({ enabled: canReadCatalog });
  const sinksQuery = useSinks({ enabled: canReadCatalog });
  const policiesQuery = usePolicies(canReadCatalog);
  const pipelinesQuery = usePipelines(canReadCatalog);
  const keysQuery = useKeys(canReadKeys);
  const credentialKeysQuery = useCredentialKeys(canManageConnections && !canReadKeys);

  const connections = useMemo(() => connectionsQuery.data ?? [], [connectionsQuery.data]);
  const sinks = useMemo(() => sinksQuery.data ?? [], [sinksQuery.data]);
  const policies = useMemo(() => policiesQuery.data ?? [], [policiesQuery.data]);
  const allPipelines = useMemo(() => pipelinesQuery.data ?? [], [pipelinesQuery.data]);
  const keys = useMemo(
    () => (canReadKeys ? (keysQuery.data ?? []) : (credentialKeysQuery.data ?? [])),
    [canReadKeys, keysQuery.data, credentialKeysQuery.data],
  );

  const selectedConnection = useMemo(
    () => connections.find((c) => c.id === wizardState.connectionId) ?? null,
    [connections, wizardState.connectionId],
  );
  const selectedSink = useMemo(
    () => sinks.find((s) => s.id === wizardState.sinkId) ?? null,
    [sinks, wizardState.sinkId],
  );
  const matchingPolicies = useMemo(() => {
    if (!selectedConnection || !selectedSink) return policies;
    return policies.filter(
      (p) => p.connection_id === selectedConnection.id && p.sink_id === selectedSink.id,
    );
  }, [policies, selectedConnection, selectedSink]);
  const selectedPolicy = useMemo(() => {
    if (!selectedConnection || !selectedSink || !wizardState.policyId) return null;
    return matchingPolicies.find((p) => p.id === wizardState.policyId) ?? null;
  }, [matchingPolicies, selectedConnection, selectedSink, wizardState.policyId]);
  const isPolicyEndpointConsistent =
    selectedConnection !== null &&
    selectedSink !== null &&
    selectedPolicy !== null &&
    selectedPolicy.connection_id === selectedConnection.id &&
    selectedPolicy.sink_id === selectedSink.id;
  const isStep5EndpointsLoading =
    connectionsQuery.isLoading || sinksQuery.isLoading || policiesQuery.isLoading;
  const hasStep5PolicyMismatch = !isStep5EndpointsLoading && !isPolicyEndpointConsistent;

  // Step 1 queries & inline source form
  const snapshotsQuery = useSnapshots(canReadCatalog ? (selectedConnection?.id ?? null) : null, {
    enabled: canReadCatalog,
  });
  const snapshots = useMemo(() => snapshotsQuery.data ?? [], [snapshotsQuery.data]);
  const discoveryJobsQuery = useDiscoveryJobs(
    canReadCatalog ? (selectedConnection?.id ?? null) : null,
    { enabled: canReadCatalog },
  );
  const discoveryJobs = useMemo(() => discoveryJobsQuery.data ?? [], [discoveryJobsQuery.data]);
  const activeDiscoveryJob = discoveryJobs.find(
    (j) => j.status === 'pending' || j.status === 'leased',
  );
  const triggerDiscovery = useTriggerDiscovery(selectedConnection?.id ?? '');
  const [discoveryErrorState, setDiscoveryErrorState] = useState<{
    connectionId: string;
    message: string;
  } | null>(null);
  const discoveryError =
    discoveryErrorState && discoveryErrorState.connectionId === selectedConnection?.id
      ? discoveryErrorState.message
      : null;

  const effectiveSnapshot = useMemo(() => {
    if (wizardState.snapshotId) {
      const match = snapshots.find((s) => s.id === wizardState.snapshotId);
      if (match) return match;
    }
    return latestSnapshot(snapshots) ?? null;
  }, [snapshots, wizardState.snapshotId]);

  const [showNewSourceForm, setShowNewSourceForm] = useState(false);
  const [sourceForm, setSourceForm] = useState<ConnectionFormState>(() => emptyConnectionForm());
  const [sourceFieldErrors, setSourceFieldErrors] = useState<ConnectionFieldErrors>({});
  const [sourceFormError, setSourceFormError] = useState<string | null>(null);
  const [sourceTestResult, setSourceTestResult] = useState<ConnectionTestResponse | null>(null);
  const testConnection = useTestConnection();
  const createConnection = useCreateConnection();

  // Step 2 inline sink form
  const [showNewSinkForm, setShowNewSinkForm] = useState(false);
  const [sinkForm, setSinkForm] = useState<SinkFormState>(() => emptySinkForm());
  const [sinkFieldErrors, setSinkFieldErrors] = useState<SinkFieldErrors>({});
  const [sinkFormError, setSinkFormError] = useState<string | null>(null);
  const [sinkTestResult, setSinkTestResult] = useState<ConnectionTestResponse | null>(null);
  const testSink = useTestSink();
  const createSink = useCreateSink();

  // Inline secret creation dialog state for Steps 1 and 2
  const [secretDialogTarget, setSecretDialogTarget] = useState<WizardSecretDialogTarget | null>(
    null,
  );
  const secretTriggerRef = useRef<HTMLElement | null>(null);

  const openSecretDialog = (target: WizardSecretDialogTarget) => {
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
    secretDialogTarget === 'source-ssh' || secretDialogTarget === 'sink-ssh';

  const isTlsSecretDialog = secretDialogTarget === 'source-tls';

  const defaultSshCredentialMode = (() => {
    switch (secretDialogTarget) {
      case 'source-ssh':
        return sourceForm.sshTunnelMethod === 'password' ? 'password' : 'ssh_key';
      case 'sink-ssh':
        return sinkForm.sshTunnelMethod === 'password' ? 'password' : 'ssh_key';
      default:
        return 'ssh_key';
    }
  })();

  const secretDialogConnectorKind = (() => {
    switch (secretDialogTarget) {
      case 'source':
        return sourceForm.kind;
      case 'sink':
        return sinkForm.kind;
      default:
        return undefined;
    }
  })();

  const defaultConnectionCredentialFormat = (() => {
    switch (secretDialogTarget) {
      case 'source':
        return inferDefaultConnectionCredentialFormat(sourceForm.kind, sourceForm.uri);
      case 'sink':
        return inferDefaultConnectionCredentialFormat(sinkForm.kind, sinkForm.objectStoreUrl);
      default:
        return 'raw' as const;
    }
  })();

  const secretDialogAllowedPurposes = (() => {
    switch (secretDialogTarget) {
      case 'source':
        return creatableConnectorSecretPurposes('connection', sourceForm.kind);
      case 'source-tls':
        return ['tls_client_cert'] as const;
      case 'sink':
        return creatableConnectorSecretPurposes('sink', sinkForm.kind);
      case 'source-ssh':
      case 'sink-ssh':
        return ['ssh_tunnel_credential'] as const;
      case null:
        return creatableConnectorSecretPurposes('connection', '');
    }
  })();

  const secretDialogTitle = isSshSecretDialog
    ? 'New SSH Tunnel Secret'
    : isTlsSecretDialog
      ? 'New TLS Client Certificate Secret'
      : 'New Credential Secret';

  const secretDialogErrorTitle = isSshSecretDialog
    ? 'Unable to open New SSH Tunnel Secret'
    : isTlsSecretDialog
      ? 'Unable to open New TLS Client Certificate Secret'
      : 'Unable to open New Credential Secret';

  // Step 3 catalog, classifications & inline policy draft creation
  const catalogQuery = useCatalog(canReadCatalog ? (effectiveSnapshot?.id ?? null) : null);
  const catalogTables = useMemo(() => catalogQuery.data?.tables ?? [], [catalogQuery.data?.tables]);
  const isCatalogLoading = snapshotsQuery.isLoading || catalogQuery.isLoading;
  const isCatalogError = snapshotsQuery.isError || catalogQuery.isError;
  const eligibleTables = useMemo(() => getEligibleCatalogTables(catalogTables), [catalogTables]);
  const eligibleTableKeys = useMemo(
    () => new Set(eligibleTables.map((t) => tableKey(t.schema_name, t.table_name))),
    [eligibleTables],
  );
  const classificationsQuery = useClassifications(
    canReadCatalog ? (effectiveSnapshot?.id ?? null) : null,
    { limit: 100 },
  );
  const classifications = useMemo(
    () => classificationsQuery.data?.pages.flatMap((page) => page.items) ?? [],
    [classificationsQuery.data?.pages],
  );
  const fetchNextClassificationsPage = classificationsQuery.fetchNextPage;
  const hasMoreClassifications = Boolean(classificationsQuery.hasNextPage);
  const isFetchingMoreClassifications = classificationsQuery.isFetchingNextPage;
  const classificationsFailed = classificationsQuery.isError;
  useEffect(() => {
    if (
      wizardState.activeStep !== 3 ||
      !canReadCatalog ||
      !effectiveSnapshot?.id ||
      !hasMoreClassifications ||
      isFetchingMoreClassifications ||
      classificationsFailed
    ) {
      return;
    }
    void fetchNextClassificationsPage();
  }, [
    wizardState.activeStep,
    canReadCatalog,
    effectiveSnapshot?.id,
    hasMoreClassifications,
    isFetchingMoreClassifications,
    classificationsFailed,
    fetchNextClassificationsPage,
  ]);
  const classificationsIncomplete =
    Boolean(effectiveSnapshot?.id) &&
    (classificationsQuery.isLoading ||
      isFetchingMoreClassifications ||
      hasMoreClassifications ||
      classificationsFailed);
  const reviewClassifications = useReviewClassifications(effectiveSnapshot?.id ?? null);
  const [classificationReviewErrorState, setClassificationReviewErrorState] = useState<{
    snapshotId: string | null;
    message: string;
  } | null>(null);
  const classificationReviewError = useMemo(() => {
    if (reviewClassifications.isPending) {
      return null;
    }
    const activeSnapshotId = effectiveSnapshot?.id ?? null;
    if (
      classificationReviewErrorState &&
      classificationReviewErrorState.snapshotId === activeSnapshotId
    ) {
      return classificationReviewErrorState.message;
    }
    return null;
  }, [classificationReviewErrorState, effectiveSnapshot?.id, reviewClassifications.isPending]);

  const [policyModeOverride, setPolicyModeOverride] = useState<'existing' | 'create' | null>(null);
  const policyMode: 'existing' | 'create' =
    policyModeOverride ??
    (matchingPolicies.length > 0 || policiesQuery.isLoading || policiesQuery.isError
      ? 'existing'
      : 'create');

  // Deny-by-default: start with no tables selected when switching snapshots; users explicitly opt in.
  const [selectedTableKeys, setSelectedTableKeys] = useState<Set<string>>(() => new Set());
  const [tableSelectionInitializedFor, setTableSelectionInitializedFor] = useState<string | null>(
    null,
  );
  if (effectiveSnapshot?.id && tableSelectionInitializedFor !== effectiveSnapshot.id) {
    setTableSelectionInitializedFor(effectiveSnapshot.id);
    setSelectedTableKeys(new Set());
  }
  const selectedEligibleCount = useMemo(() => {
    let count = 0;
    for (const key of selectedTableKeys) {
      if (eligibleTableKeys.has(key)) count += 1;
    }
    return count;
  }, [selectedTableKeys, eligibleTableKeys]);
  const createDraftDisabledReason = isCatalogLoading
    ? 'Wait for discovered tables to finish loading.'
    : isCatalogError
      ? 'Retry loading discovered tables before creating a deny-by-default draft.'
      : classificationsIncomplete
        ? classificationsFailed
          ? 'Retry loading classifications before creating a deny-by-default draft.'
          : 'Wait for all classification suggestions to finish loading.'
        : eligibleTables.length === 0
          ? 'Discover at least one table with a supported column to create a draft.'
          : selectedEligibleCount === 0
            ? 'Select at least one table to allow-list.'
            : undefined;

  const [draftPolicyName, setDraftPolicyName] = useState('');
  const [draftPolicyEnv, setDraftPolicyEnv] = useState<PolicyEnvironment>('lower-env');
  const [draftPolicyTargetMode, setDraftPolicyTargetMode] = useState<TargetMode>('lake');
  const [policyCreateError, setPolicyCreateError] = useState<string | null>(null);
  const [creatingPolicyDraft, setCreatingPolicyDraft] = useState(false);
  const pendingDraftPolicyRef = useRef<{
    id: string;
    name: string;
    fingerprint: string;
  } | null>(null);
  const createPolicy = useCreatePolicy();

  // Step 4 policy versions & approval tracking
  const allVersionsQuery = usePolicyVersionSummaries(
    canReadCatalog ? (selectedPolicy?.id ?? null) : null,
  );
  const allVersions = useMemo(() => allVersionsQuery.data ?? [], [allVersionsQuery.data]);
  const selectedVersionSummary = useMemo(() => {
    if (allVersions.length === 0) return null;
    if (wizardState.policyVersion !== null) {
      const exact = allVersions.find((v) => v.version === wizardState.policyVersion);
      if (exact) return exact;
    }
    const approved = allVersions.find((v) => v.state === 'approved');
    return approved ?? allVersions[0] ?? null;
  }, [allVersions, wizardState.policyVersion]);

  const selectedVersionNumber =
    selectedVersionSummary?.version ??
    wizardState.policyVersion ??
    selectedPolicy?.latest_approved_version ??
    null;

  const isSelectedVersionApproved =
    selectedVersionSummary?.state === 'approved' ||
    (selectedPolicy !== null &&
      selectedPolicy.latest_approved_version != null &&
      (selectedVersionNumber === null ||
        selectedPolicy.latest_approved_version === selectedVersionNumber));

  const submitPolicyVersion = useSubmitPolicyVersion(selectedPolicy?.id ?? '');
  const policyDecision = usePolicyDecision();
  const [approvalComment, setApprovalComment] = useState('');
  const [approvalActionError, setApprovalActionError] = useState<string | null>(null);
  const [resumeSavedNotice, setResumeSavedNotice] = useState(false);

  // Fallback polling while waiting on Step 4 if realtime WebSocket is not connected.
  const refetchVersions = allVersionsQuery.refetch;
  const refetchPolicies = policiesQuery.refetch;
  useEffect(() => {
    if (
      wizardState.activeStep !== 4 ||
      !selectedPolicy?.id ||
      selectedVersionSummary?.state !== 'in_review' ||
      realtimeState === 'connected'
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      void refetchVersions();
      void refetchPolicies();
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [
    wizardState.activeStep,
    selectedPolicy?.id,
    selectedVersionSummary?.state,
    realtimeState,
    refetchVersions,
    refetchPolicies,
  ]);

  // Step 5 pipeline schedule, drift gate, destination naming & creation
  const effectivePipelineName =
    wizardState.pipelineName || suggestPipelineName(selectedConnection?.name, selectedSink?.name);
  const [pipelineNameInput, setPipelineNameInput] = useState(effectivePipelineName);
  const [pipelineNameTouched, setPipelineNameTouched] = useState(Boolean(wizardState.pipelineName));
  const resolvedPipelineName = pipelineNameTouched
    ? pipelineNameInput
    : suggestPipelineName(selectedConnection?.name, selectedSink?.name);

  const [driftPolicy, setDriftPolicy] = useState<DriftPolicy | ''>('');
  const [namingModeOverride, setNamingModeOverride] = useState<
    DestinationNamingDraft['mode'] | null
  >(null);
  const [namingFormat, setNamingFormat] = useState('');
  const [tablePrefix, setTablePrefix] = useState('');
  const [includeMetadataColumns, setIncludeMetadataColumns] = useState(false);
  const [scheduleRows, setScheduleRows] = useState<WizardScheduleRow[]>([
    {
      id: 'row-1',
      label: 'Primary sync',
      mode: 'manual',
      cron: DEFAULT_PRESET_CRON,
      timezone: 'UTC',
      enabled: true,
    },
  ]);
  const [pipelineCreateError, setPipelineCreateError] = useState<string | null>(null);
  const createPipeline = useCreatePipeline();

  // Keep state transitions centralized; persistence and URL sync happen in useEffect above.
  const commitState = useCallback(
    (
      patch: Partial<PipelineWizardPersistedState>,
      options?: { suppressPolicyResetAnnouncement?: boolean },
    ) => {
      const prev = wizardState;
      const next = applyWizardStateTransition(prev, patch);
      const endpointChanged =
        next.connectionId !== prev.connectionId || next.sinkId !== prev.sinkId;
      const clearedSelectedPolicy =
        endpointChanged && prev.policyId !== null && next.policyId === null;

      setWizardState((current) => applyWizardStateTransition(current, patch));

      if (next.connectionId !== prev.connectionId) {
        setDiscoveryErrorState(null);
        setClassificationReviewErrorState(null);
      } else if (next.snapshotId !== prev.snapshotId) {
        setClassificationReviewErrorState(null);
      }

      if (endpointChanged) {
        setPipelineNameTouched(false);
        setPipelineNameInput('');
        setPolicyModeOverride(null);
        setNamingModeOverride(null);
        setApprovalActionError(null);
        setPipelineCreateError(null);
      }

      if (clearedSelectedPolicy && !options?.suppressPolicyResetAnnouncement) {
        announce(
          'Policy selection cleared for the new endpoint pair. Select or create a matching policy on Step 3.',
        );
      }
    },
    [wizardState, announce],
  );

  const effectiveNamingMode = namingModeOverride ?? defaultNamespaceModeForSink(selectedSink);
  const namingDraft: DestinationNamingDraft = useMemo(
    () => ({
      mode: effectiveNamingMode,
      format: namingFormat,
      tablePrefix,
    }),
    [effectiveNamingMode, namingFormat, tablePrefix],
  );

  const policyVersionDetailQuery = usePolicyVersion(
    canReadCatalog ? (selectedPolicy?.id ?? null) : null,
    isSelectedVersionApproved ? selectedVersionNumber : null,
  );
  const policyTables: readonly SourceTableRef[] = useMemo(() => {
    const tables = policyVersionDetailQuery.data?.version.definition.tables;
    if (!tables || tables.length === 0) return EMPTY_TABLES;
    return tables.map((t) => ({
      schema_name: t.schema_name,
      table_name: t.table_name,
    }));
  }, [policyVersionDetailQuery.data?.version.definition.tables]);

  const siblingPolicyTables = useSiblingPolicyTables(selectedSink?.id ?? null, allPipelines);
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

  const timeZoneOptions = useMemo(() => getTimeZoneOptions(), []);

  // Copy feedback helpers for approval link & handoff link
  const approvalCopy = useCopyFeedback({ allowExecCommandFallback: true });
  const handoffCopy = useCopyFeedback({ allowExecCommandFallback: true });

  const effectiveSnapshotId = effectiveSnapshot?.id ?? null;
  const selectedVersionSummaryId = selectedVersionSummary?.id ?? null;

  const buildWizardHandoffUrl = useCallback(
    (step: WizardStepNumber) =>
      buildAbsoluteRouteUrl({
        screen: 'pipelines',
        params: {
          wizard: 'setup',
          step: stepNumberToParam(step),
          ...(wizardState.connectionId ? { connectionId: wizardState.connectionId } : {}),
          ...(effectiveSnapshotId ? { snapshotId: effectiveSnapshotId } : {}),
          ...(wizardState.sinkId ? { sinkId: wizardState.sinkId } : {}),
          ...(wizardState.policyId ? { policyId: wizardState.policyId } : {}),
          ...(selectedVersionNumber !== null ? { version: String(selectedVersionNumber) } : {}),
        },
      }),
    [
      wizardState.connectionId,
      effectiveSnapshotId,
      wizardState.sinkId,
      wizardState.policyId,
      selectedVersionNumber,
    ],
  );

  const approvalLinkUrl = useMemo(() => {
    if (!selectedPolicy) return buildWizardHandoffUrl(4);
    return buildAbsoluteRouteUrl({
      screen: 'approvals',
      params: {
        policyId: selectedPolicy.id,
        ...(selectedVersionSummaryId ? { versionId: selectedVersionSummaryId } : {}),
      },
    });
  }, [selectedPolicy, selectedVersionSummaryId, buildWizardHandoffUrl]);

  const handleCopyText = useCallback(
    async (text: string, copyFn: (value: string) => Promise<boolean>, label: string) => {
      const ok = await copyFn(text);
      if (ok) {
        announce(`${label} copied to clipboard.`);
      }
    },
    [announce],
  );

  const emptySourceJson = useMemo(() => JSON.stringify(emptyConnectionForm()), []);
  const emptySinkJson = useMemo(() => JSON.stringify(emptySinkForm()), []);
  const hasUnsavedInMemoryEdits = useMemo(() => {
    if (showNewSourceForm && JSON.stringify(sourceForm) !== emptySourceJson) return true;
    if (showNewSinkForm && JSON.stringify(sinkForm) !== emptySinkJson) return true;
    if (
      policyMode === 'create' &&
      (draftPolicyName.trim().length > 0 ||
        selectedTableKeys.size > 0 ||
        draftPolicyEnv !== 'lower-env' ||
        draftPolicyTargetMode !== 'lake')
    ) {
      return true;
    }
    if (approvalComment.trim().length > 0) return true;
    if (
      driftPolicy !== '' ||
      namingModeOverride !== null ||
      namingFormat.trim().length > 0 ||
      tablePrefix.trim().length > 0 ||
      includeMetadataColumns ||
      scheduleRows.length > 1 ||
      scheduleRows[0]?.mode === 'scheduled'
    ) {
      return true;
    }
    return false;
  }, [
    showNewSourceForm,
    sourceForm,
    emptySourceJson,
    showNewSinkForm,
    sinkForm,
    emptySinkJson,
    policyMode,
    draftPolicyName,
    selectedTableKeys,
    draftPolicyEnv,
    draftPolicyTargetMode,
    approvalComment,
    driftPolicy,
    namingModeOverride,
    namingFormat,
    tablePrefix,
    includeMetadataColumns,
    scheduleRows,
  ]);

  const discardInMemoryEdits = useCallback(() => {
    setShowNewSourceForm(false);
    setSourceForm(emptyConnectionForm());
    setSourceFieldErrors({});
    setSourceFormError(null);
    setSourceTestResult(null);
    setShowNewSinkForm(false);
    setSinkForm(emptySinkForm());
    setSinkFieldErrors({});
    setSinkFormError(null);
    setSinkTestResult(null);
    setDraftPolicyName('');
    setDraftPolicyEnv('lower-env');
    setDraftPolicyTargetMode('lake');
    setSelectedTableKeys(new Set());
    setPolicyCreateError(null);
    setApprovalComment('');
    setApprovalActionError(null);
    setDriftPolicy('');
    setNamingModeOverride(null);
    setNamingFormat('');
    setTablePrefix('');
    setScheduleRows([
      {
        id: 'row-1',
        label: 'Primary sync',
        mode: 'manual',
        cron: DEFAULT_PRESET_CRON,
        timezone: 'UTC',
        enabled: true,
      },
    ]);
    setPipelineCreateError(null);
  }, []);

  useEffect(() => {
    if (onRegisterDirtyGuard) {
      if (!hasUnsavedInMemoryEdits) {
        onRegisterDirtyGuard(null);
        return undefined;
      }
      onRegisterDirtyGuard({
        title: 'Unsaved wizard inputs',
        description:
          'You have unsaved form inputs in Guided Pipeline Setup that are not stored in sessionStorage. Discard them or stay on the wizard?',
        discardLabel: 'Discard inputs',
        canSave: false,
        saveDisabledReason: 'Submit the active wizard form to save these inputs.',
        discard: discardInMemoryEdits,
        save: () => Promise.resolve(),
      });
      return () => onRegisterDirtyGuard(null);
    }
    if (!hasUnsavedInMemoryEdits) return undefined;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [hasUnsavedInMemoryEdits, onRegisterDirtyGuard, discardInMemoryEdits]);

  const handleRequestExit = useCallback(() => {
    if (hasUnsavedInMemoryEdits && onRequestNavigation) {
      onRequestNavigation(onExit);
      return;
    }
    onExit();
  }, [hasUnsavedInMemoryEdits, onRequestNavigation, onExit]);

  // Step completion flags
  const step1Complete = Boolean(selectedConnection);
  const step2Complete = Boolean(selectedSink);
  const step3Complete = Boolean(selectedPolicy);
  const step4Complete = Boolean(selectedPolicy && isSelectedVersionApproved);

  const isStepCompleted = (step: WizardStepNumber): boolean => {
    switch (step) {
      case 1:
        return step1Complete && wizardState.activeStep > 1;
      case 2:
        return step2Complete && wizardState.activeStep > 2;
      case 3:
        return step3Complete && wizardState.activeStep > 3;
      case 4:
        return step4Complete && wizardState.activeStep > 4;
      case 5:
        return false;
    }
  };

  const canJumpToStep = (step: WizardStepNumber): boolean => {
    if (step === 1) return true;
    if (step === 2) return step1Complete;
    if (step === 3) return step1Complete && step2Complete;
    if (step === 4) return step1Complete && step2Complete && step3Complete;
    return step1Complete && step2Complete && step3Complete && step4Complete;
  };

  // Handlers: Step 1 inline source test & create
  const handleTestNewSource = () => {
    const built = validateAndBuildConnectionPayload(sourceForm, {
      requireName: false,
      validateUuid: true,
      keys,
    });
    if (built.error) {
      setSourceFormError(built.error);
      setSourceFieldErrors(built.fieldErrors ?? {});
      return;
    }
    setSourceFormError(null);
    setSourceFieldErrors({});
    testConnection.mutate(
      {
        kind: built.kind,
        config: built.config,
        ...(built.secret_id ? { secret_id: built.secret_id } : {}),
        ...(built.ssh_tunnel_secret_id ? { ssh_tunnel_secret_id: built.ssh_tunnel_secret_id } : {}),
      },
      {
        onSuccess: (res) => setSourceTestResult(res),
        onError: (err) => setSourceFormError(errorMessage(err)),
      },
    );
  };

  const handleCreateNewSource = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    const built = validateAndBuildConnectionPayload(sourceForm, {
      requireName: true,
      validateUuid: true,
      keys,
    });
    if (built.error) {
      setSourceFormError(built.error);
      setSourceFieldErrors(built.fieldErrors ?? {});
      return;
    }
    setSourceFormError(null);
    setSourceFieldErrors({});
    createConnection.mutate(
      {
        name: built.name,
        kind: built.kind,
        config: built.config,
        ...(built.secret_id ? { secret_id: built.secret_id } : {}),
        ...(built.ssh_tunnel_secret_id ? { ssh_tunnel_secret_id: built.ssh_tunnel_secret_id } : {}),
      },
      {
        onSuccess: (created) => {
          const clearedPolicy =
            wizardState.policyId !== null && created.id !== wizardState.connectionId;
          setShowNewSourceForm(false);
          setSourceForm(emptyConnectionForm());
          setSourceTestResult(null);
          commitState({ connectionId: created.id }, { suppressPolicyResetAnnouncement: true });
          announce(
            clearedPolicy
              ? `Registered source ${created.name}. Policy selection cleared for the new endpoint pair.`
              : `Registered source ${created.name}.`,
          );
        },
        onError: (err) => setSourceFormError(errorMessage(err)),
      },
    );
  };

  // Handlers: Step 2 inline sink test & create
  const handleTestNewSink = () => {
    const built = validateAndBuildSinkPayload(sinkForm, {
      requireName: false,
      validateUuid: true,
      keys,
    });
    if (built.error) {
      setSinkFormError(built.error);
      setSinkFieldErrors(built.fieldErrors ?? {});
      return;
    }
    setSinkFormError(null);
    setSinkFieldErrors({});
    testSink.mutate(
      {
        kind: built.kind,
        config: built.config,
        object_store_url: built.object_store_url,
        ...(built.secret_id ? { secret_id: built.secret_id } : {}),
        ...(built.ssh_tunnel_secret_id ? { ssh_tunnel_secret_id: built.ssh_tunnel_secret_id } : {}),
      },
      {
        onSuccess: (res) => setSinkTestResult(res),
        onError: (err) => setSinkFormError(errorMessage(err)),
      },
    );
  };

  const handleCreateNewSink = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    const built = validateAndBuildSinkPayload(sinkForm, {
      requireName: true,
      validateUuid: true,
      keys,
    });
    if (built.error) {
      setSinkFormError(built.error);
      setSinkFieldErrors(built.fieldErrors ?? {});
      return;
    }
    setSinkFormError(null);
    setSinkFieldErrors({});
    createSink.mutate(
      {
        name: built.name,
        kind: built.kind,
        config: built.config,
        object_store_url: built.object_store_url,
        ...(built.secret_id ? { secret_id: built.secret_id } : {}),
        ...(built.ssh_tunnel_secret_id ? { ssh_tunnel_secret_id: built.ssh_tunnel_secret_id } : {}),
      },
      {
        onSuccess: (created) => {
          const clearedPolicy = wizardState.policyId !== null && created.id !== wizardState.sinkId;
          setShowNewSinkForm(false);
          setSinkForm(emptySinkForm());
          setSinkTestResult(null);
          commitState({ sinkId: created.id }, { suppressPolicyResetAnnouncement: true });
          announce(
            clearedPolicy
              ? `Registered sink ${created.name}. Policy selection cleared for the new endpoint pair.`
              : `Registered sink ${created.name}.`,
          );
        },
        onError: (err) => setSinkFormError(errorMessage(err)),
      },
    );
  };

  // Handlers: Step 3 select existing policy or create deny-by-default draft
  const handleSelectExistingPolicy = (policy: Policy) => {
    commitState({
      policyId: policy.id,
      policyVersion: policy.latest_approved_version ?? null,
    });
  };

  const handleCreatePolicyDraft = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!selectedConnection || !selectedSink) {
      setPolicyCreateError('Select a source and target sink first.');
      return;
    }
    if (isCatalogLoading) {
      setPolicyCreateError(
        'Wait for discovered tables to finish loading before creating a policy draft.',
      );
      return;
    }
    if (isCatalogError) {
      setPolicyCreateError(
        'Unable to load discovered tables for this snapshot. Retry loading tables before creating a policy draft.',
      );
      return;
    }
    if (classificationsIncomplete) {
      setPolicyCreateError(
        classificationsFailed
          ? 'Classification suggestions failed to load. Retry loading classifications before generating a deny-by-default draft.'
          : 'Wait for all classification suggestions to finish loading before generating a deny-by-default draft.',
      );
      return;
    }
    if (eligibleTables.length === 0) {
      setPolicyCreateError(
        'Discover at least one table with a supported column before creating a new deny-by-default draft.',
      );
      return;
    }
    if (selectedEligibleCount === 0) {
      setPolicyCreateError('Select at least one table to allow-list before creating a draft.');
      return;
    }

    const definition = buildDenyByDefaultPolicyDefinition({
      tables: catalogTables,
      selectedTableKeys,
      classifications,
      environment: draftPolicyEnv,
    });
    if (!isValidPolicyDraftDefinition(definition)) {
      setPolicyCreateError(
        'Policy draft must include at least one discovered table with at least one supported column.',
      );
      return;
    }

    const trimmedName =
      draftPolicyName.trim() || `${selectedConnection.name} to ${selectedSink.name} De-ID`;
    const fingerprint = [
      trimmedName,
      draftPolicyEnv,
      draftPolicyTargetMode,
      selectedConnection.id,
      selectedSink.id,
    ].join('|');

    setPolicyCreateError(null);
    setCreatingPolicyDraft(true);
    let targetPolicyId: string | null = null;
    let targetPolicyName: string;
    try {
      if (pendingDraftPolicyRef.current?.fingerprint === fingerprint) {
        targetPolicyId = pendingDraftPolicyRef.current.id;
        targetPolicyName = pendingDraftPolicyRef.current.name;
      } else {
        const createdPolicy = await createPolicy.mutateAsync({
          name: trimmedName,
          description: `Guided setup deny-by-default policy for ${selectedConnection.name} -> ${selectedSink.name}`,
          environment: draftPolicyEnv,
          target_mode: draftPolicyTargetMode,
          connection_id: selectedConnection.id,
          sink_id: selectedSink.id,
        });
        targetPolicyId = createdPolicy.id;
        targetPolicyName = createdPolicy.name;
        pendingDraftPolicyRef.current = {
          id: createdPolicy.id,
          name: createdPolicy.name,
          fingerprint,
        };
      }

      const createdVersion = await apiCall('post', '/policies/{id}/versions', {
        path: { id: targetPolicyId },
        body: { definition },
      });

      pendingDraftPolicyRef.current = null;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['policies'], exact: true }),
        queryClient.invalidateQueries({
          queryKey: ['policies', targetPolicyId, 'versions-list'],
        }),
      ]);

      setDraftPolicyName('');
      setSelectedTableKeys(new Set());
      commitState({
        policyId: targetPolicyId,
        policyVersion: createdVersion.version,
        activeStep: 4,
      });
      announce(`Created deny-by-default policy ${targetPolicyName} v${createdVersion.version}.`);
    } catch (err) {
      if (targetPolicyId) {
        void queryClient.invalidateQueries({ queryKey: ['policies'], exact: true });
      }
      setPolicyCreateError(errorMessage(err));
    } finally {
      setCreatingPolicyDraft(false);
    }
  };

  // Handlers: Step 4 submit & peer approve
  const handleSubmitForApproval = () => {
    if (!selectedPolicy || selectedVersionNumber === null) return;
    setApprovalActionError(null);
    submitPolicyVersion.mutate(selectedVersionNumber, {
      onSuccess: () => {
        announce(`Submitted ${selectedPolicy.name} v${selectedVersionNumber} for peer approval.`);
      },
      onError: (err) => setApprovalActionError(errorMessage(err)),
    });
  };

  const handlePeerApprove = () => {
    if (!selectedPolicy || selectedVersionNumber === null) return;
    setApprovalActionError(null);
    policyDecision.mutate(
      {
        policyId: selectedPolicy.id,
        version: selectedVersionNumber,
        decision: 'approve',
        body: {
          comment: approvalComment.trim() || 'Approved via Guided Pipeline Setup.',
        },
      },
      {
        onSuccess: () => {
          setApprovalComment('');
          announce(`Approved ${selectedPolicy.name} v${selectedVersionNumber}.`);
        },
        onError: (err) => setApprovalActionError(errorMessage(err)),
      },
    );
  };

  const handleSaveAndResumeLater = () => {
    saveWizardState(userId, wizardState);
    setResumeSavedNotice(true);
    announce('Wizard progress saved. You can return to this URL at any time to resume.');
  };

  // Handlers: Step 5 schedule & pipeline creation
  const scheduleErrors = useMemo(() => {
    const errors: Record<string, string> = {};
    for (const row of scheduleRows) {
      if (row.mode === 'scheduled') {
        const result = validateCronExpression(row.cron);
        if (!result.valid) {
          errors[row.id] = result.error;
        }
      }
    }
    return errors;
  }, [scheduleRows]);

  const hasInvalidSchedule = Object.keys(scheduleErrors).length > 0;

  const handleCreatePipeline = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!isPolicyEndpointConsistent) {
      setPipelineCreateError(
        'Selected policy does not match the chosen source and target sink. Return to Step 3 to select or create a matching approved policy.',
      );
      return;
    }
    if (!selectedPolicy || selectedVersionNumber === null || !isSelectedVersionApproved) return;
    const trimmedName = resolvedPipelineName.trim();
    if (!trimmedName) {
      setPipelineCreateError('Pipeline name is required.');
      return;
    }
    if (hasInvalidSchedule) {
      setPipelineCreateError('Fix invalid cron schedule expressions before creating the pipeline.');
      return;
    }
    if (!namingValidation.isValid) {
      setPipelineCreateError(
        'Fix destination naming validation errors before creating the pipeline.',
      );
      return;
    }

    const serializedSchedules: PipelineScheduleEntryInput[] = scheduleRows
      .filter((row) => row.mode === 'scheduled')
      .map((row) => ({
        label: row.label.trim() || null,
        cron: row.cron.trim(),
        timezone: row.timezone || 'UTC',
        enabled: row.enabled,
      }));
    const primarySchedule =
      serializedSchedules.find((s) => s.enabled) ?? serializedSchedules[0] ?? null;

    setPipelineCreateError(null);
    createPipeline.mutate(
      {
        name: trimmedName,
        policy_id: selectedPolicy.id,
        policy_version: selectedVersionNumber,
        connection_id: selectedPolicy.connection_id,
        sink_id: selectedPolicy.sink_id,
        target_mode: selectedPolicy.target_mode,
        ...(driftPolicy ? { drift_policy: driftPolicy } : {}),
        schedules: serializedSchedules,
        schedule_cron: primarySchedule ? primarySchedule.cron : null,
        schedule_timezone: primarySchedule ? (primarySchedule.timezone ?? null) : null,
        ...(effectiveNamingMode ? { destination_namespace_mode: effectiveNamingMode } : {}),
        destination_namespace_format:
          effectiveNamingMode === 'custom' ? namingDraft.format.trim() || null : null,
        destination_table_prefix: namingDraft.tablePrefix.trim() || null,
        include_destination_metadata_columns: includeMetadataColumns,
      },
      {
        onSuccess: (created) => {
          clearWizardState(userId);
          announce(`Created pipeline ${created.name}.`);
          onCreated(created);
        },
        onError: (err) => setPipelineCreateError(errorMessage(err)),
      },
    );
  };

  const pendingClassifications = useMemo(
    () => classifications.filter((c) => c.status === 'pending'),
    [classifications],
  );

  const pendingClassificationsHeadingId = useId();
  const allowListWarningId = useId();
  const selectAllTablesRef = useRef<HTMLButtonElement | null>(null);
  const createPolicyDraftButtonRef = useRef<HTMLButtonElement | null>(null);
  const addScheduleButtonRef = useRef<HTMLButtonElement | null>(null);

  const { armRemovalFocus: armClassificationRemovalFocus, getItemRef: getClassificationItemRef } =
    useListRemovalFocus({
      itemCount: pendingClassifications.length,
      fallbackRef: selectAllTablesRef,
      fallbackRefs: [createPolicyDraftButtonRef],
    });

  const armClearTablesFocusRestore = useDismissFocusRestore({
    isVisible: selectedEligibleCount > 0,
    returnFocusRef: selectAllTablesRef,
  });

  const { armRemovalFocus: armScheduleRemovalFocus, getItemRef: getScheduleRemoveRef } =
    useListRemovalFocus({
      itemCount: scheduleRows.length,
      fallbackRef: addScheduleButtonRef,
    });

  const policyStatusLabel = selectedPolicy
    ? `${selectedPolicy.name}${selectedVersionNumber !== null ? ` v${selectedVersionNumber}` : ''}`
    : 'Not configured';
  const effectivePolicyState: PolicyVersionSummary['state'] | null =
    selectedVersionSummary?.state ?? (isSelectedVersionApproved ? 'approved' : null);

  return (
    <section
      aria-label="Guided Pipeline Setup"
      data-testid="guided-pipeline-setup-wizard"
      className="rounded-xl border border-slate-200 bg-white overflow-hidden"
    >
      {/* Card Header */}
      <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
        <Heading level="section">Guided Pipeline Setup</Heading>
        <OutlinedButton size="sm" onClick={handleRequestExit}>
          Exit wizard
        </OutlinedButton>
      </div>

      {/* Horizontal 5-Step Progress Bar */}
      <div className="px-6 py-4 border-b border-slate-100 bg-slate-50/50">
        <ol
          aria-label="Pipeline setup steps"
          className="flex flex-wrap items-center gap-3 sm:gap-5 text-xs font-medium"
        >
          {WIZARD_STEPS.map((step, index) => {
            const isActive = step.number === wizardState.activeStep;
            const completed = isStepCompleted(step.number);
            const jumpable = !isActive && canJumpToStep(step.number);

            return (
              <Fragment key={step.number}>
                {index > 0 && (
                  <li aria-hidden="true" className="text-slate-300">
                    <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
                  </li>
                )}
                <li
                  aria-current={isActive ? 'step' : undefined}
                  data-wizard-step={step.number}
                  className={
                    isActive
                      ? 'inline-flex items-center gap-2 px-3 py-1 rounded-full bg-indigo-100 text-indigo-800 border border-indigo-200 font-semibold'
                      : completed
                        ? 'inline-flex items-center gap-2 text-indigo-800'
                        : 'inline-flex items-center gap-2 text-slate-500'
                  }
                >
                  {isActive ? (
                    <>
                      <span className="w-4 h-4 rounded-full bg-indigo-600 text-white text-[10px] inline-flex items-center justify-center">
                        {step.number}
                      </span>
                      <span>{step.label}</span>
                    </>
                  ) : jumpable ? (
                    <button
                      type="button"
                      onClick={() => commitState({ activeStep: step.number })}
                      className="inline-flex items-center gap-2 rounded-full hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 cursor-pointer"
                    >
                      {completed ? (
                        <span className="w-5 h-5 rounded-full bg-indigo-100 text-indigo-800 inline-flex items-center justify-center">
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        </span>
                      ) : (
                        <span className="w-5 h-5 rounded-full border border-slate-300 text-slate-500 text-[11px] inline-flex items-center justify-center">
                          {step.number}
                        </span>
                      )}
                      <span>
                        {step.label}
                        {completed && <span className="sr-only"> (completed)</span>}
                      </span>
                    </button>
                  ) : (
                    <>
                      <span className="w-5 h-5 rounded-full border border-slate-300 text-slate-500 text-[11px] inline-flex items-center justify-center">
                        {step.number}
                      </span>
                      <span>{step.label}</span>
                    </>
                  )}
                </li>
              </Fragment>
            );
          })}
        </ol>
      </div>

      {/* Body */}
      <div className="p-6 space-y-5">
        {!canReadCatalog && (
          <PermissionNotice title="Catalog read permission required" badge="Restricted">
            Browsing workspace sources, sinks, policies, and pipelines requires{' '}
            <code className="font-mono">catalog:read</code> permission.
          </PermissionNotice>
        )}

        {/* Compact Configured Resource Summary Strip (Steps 2-5) */}
        {wizardState.activeStep > 1 && (
          <div
            data-testid="wizard-resource-summary"
            className="grid grid-cols-1 md:grid-cols-3 gap-4 p-4 rounded-lg bg-slate-50 border border-slate-200 text-xs"
          >
            <div className="space-y-1">
              <div className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
                Source
              </div>
              <div className="font-semibold text-slate-900">
                {selectedConnection ? (
                  <>
                    {selectedConnection.name}{' '}
                    <span className="font-normal text-slate-500">({selectedConnection.kind})</span>
                  </>
                ) : (
                  <span className="font-normal text-slate-500">Not selected</span>
                )}
              </div>
            </div>
            <div className="space-y-1 md:border-l md:border-slate-200 md:pl-4">
              <div className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
                Sink
              </div>
              <div className="font-semibold text-slate-900">
                {selectedSink ? (
                  <>
                    {selectedSink.name}{' '}
                    <span className="font-normal text-slate-500">({selectedSink.kind})</span>
                  </>
                ) : (
                  <span className="font-normal text-slate-500">Not selected</span>
                )}
              </div>
            </div>
            <div className="space-y-1 md:border-l md:border-slate-200 md:pl-4">
              <div className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
                Policy
              </div>
              <div className="font-semibold text-slate-900">
                {policyStatusLabel}{' '}
                {selectedPolicy && (
                  <span className={`font-normal ${policyStateToneClass(effectivePolicyState)}`}>
                    ({formatPolicyStateLabel(effectivePolicyState)})
                  </span>
                )}
              </div>
            </div>
          </div>
        )}

        {/* STEP 1: Source & Discovery */}
        {wizardState.activeStep === 1 && (
          <div className="space-y-4" data-testid="wizard-step-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3
                  ref={stepHeadingRef}
                  tabIndex={-1}
                  className="text-base font-semibold text-slate-900 focus-ring-visible"
                >
                  1. Select or register a source
                </h3>
                <p className="text-xs text-slate-600 mt-0.5">
                  Choose an existing SQL Server (.bak) or PostgreSQL source, or register and test a
                  new one inline.
                </p>
              </div>
              {canManageConnections && (
                <OutlinedButton
                  size="sm"
                  onClick={() => {
                    setShowNewSourceForm((prev) => !prev);
                    setSourceFormError(null);
                  }}
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  {showNewSourceForm ? 'Cancel new source' : 'Register new source'}
                </OutlinedButton>
              )}
            </div>

            {!canManageConnections && (
              <div
                role="note"
                className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-700 flex flex-wrap items-center justify-between gap-3"
              >
                <span>
                  {formatRbacRequirement(
                    'connections:manage',
                    'register new source connections or run discovery scans',
                  )}
                </span>
                <OutlinedButton
                  size="sm"
                  onClick={() =>
                    void handleCopyText(buildWizardHandoffUrl(1), handoffCopy.copy, 'Handoff link')
                  }
                >
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  {handoffCopy.status === 'copied' ? 'Handoff link copied' : 'Copy handoff link'}
                </OutlinedButton>
              </div>
            )}

            {showNewSourceForm && canManageConnections && (
              <form
                onSubmit={handleCreateNewSource}
                noValidate
                aria-label="Register new source"
                className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-4 text-xs"
              >
                <LazyWizardFormFields
                  loader={ConnectionStructuredFields}
                  title="Unable to load connection editor."
                  loadingLabel="Loading connection fields…"
                >
                  <ConnectionStructuredFields
                    idPrefix="wizard-source"
                    value={sourceForm}
                    onChange={setSourceForm}
                    fieldErrors={sourceFieldErrors}
                    canReadKeys={canReadCredentialKeys}
                    canManageKeys={canManageKeys}
                    keys={keys}
                    onCreateSecret={() => openSecretDialog('source')}
                    onCreateSshTunnelSecret={() => openSecretDialog('source-ssh')}
                    onCreateTlsSecret={() => openSecretDialog('source-tls')}
                  />
                </LazyWizardFormFields>
                {sourceTestResult && (
                  <TestResultBox
                    result={sourceTestResult}
                    onDismiss={() => setSourceTestResult(null)}
                  />
                )}
                <FormErrorSummary error={sourceFormError} />
                <div className="flex flex-wrap items-center gap-2">
                  <ActionButton
                    tone="outlined"
                    size="sm"
                    pending={testConnection.isPending}
                    pendingLabel="Testing…"
                    onClick={handleTestNewSource}
                  >
                    Test Connection
                  </ActionButton>
                  <ActionButton
                    type="submit"
                    size="sm"
                    pending={createConnection.isPending}
                    pendingLabel="Registering…"
                  >
                    Register Source
                  </ActionButton>
                </div>
              </form>
            )}

            <AsyncSection
              isLoading={connectionsQuery.isLoading}
              error={
                connectionsQuery.isError && connections.length === 0 ? connectionsQuery.error : null
              }
              isEmpty={connections.length === 0}
              onRetry={() => void connectionsQuery.refetch()}
              isRetrying={connectionsQuery.isFetching}
              loadingVariant="cards"
              loadingCount={2}
              loadingLabel="Loading source connections…"
              errorTitle="Unable to load source connections"
              errorTestId="wizard-connections-error"
              empty={
                <div className="rounded-lg border border-dashed border-slate-300 p-5 text-center text-xs text-slate-600 space-y-2">
                  <Database className="h-5 w-5 mx-auto text-slate-400" aria-hidden="true" />
                  <p className="font-medium text-slate-800">
                    No source connections registered yet.
                  </p>
                  {canManageConnections && !showNewSourceForm && (
                    <ActionButton size="sm" onClick={() => setShowNewSourceForm(true)}>
                      Register your first source
                    </ActionButton>
                  )}
                </div>
              }
            >
              <div
                className="grid grid-cols-1 sm:grid-cols-2 gap-3"
                role="radiogroup"
                aria-label="Source connections"
              >
                {connections.map((conn, index) => {
                  const selected = conn.id === wizardState.connectionId;
                  const hasSelected = connections.some((c) => c.id === wizardState.connectionId);
                  return (
                    <button
                      key={conn.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      tabIndex={selected || (!hasSelected && index === 0) ? 0 : -1}
                      onClick={() => commitState({ connectionId: conn.id })}
                      onKeyDown={(e) =>
                        handleRadioGroupKeyDown(e, connections, index, (next) =>
                          commitState({ connectionId: next.id }),
                        )
                      }
                      className={`text-left rounded-lg border p-3.5 text-xs transition-colors cursor-pointer ${
                        selected
                          ? 'border-indigo-600 bg-indigo-50/70 text-slate-900'
                          : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-800'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900">{conn.name}</span>
                        <span className="inline-flex items-center rounded-lg bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-700">
                          {conn.kind}
                        </span>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-500 font-mono truncate">
                        {conn.id}
                      </p>
                    </button>
                  );
                })}
              </div>
            </AsyncSection>

            {/* Snapshot discovery for selected source */}
            {selectedConnection && (
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 space-y-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h4 className="font-semibold text-slate-900">Discovered snapshots</h4>
                    <p className="text-[11px] text-slate-600">
                      Pick a snapshot to inspect tables and classifications in Step 3, or run a
                      discovery scan.
                    </p>
                  </div>
                  {canManageConnections && (
                    <ActionButton
                      tone="outlined"
                      size="sm"
                      pending={triggerDiscovery.isPending}
                      pendingLabel="Scanning…"
                      disabled={Boolean(activeDiscoveryJob)}
                      disabledReason={
                        activeDiscoveryJob
                          ? 'A snapshot discovery scan is already running for this source.'
                          : undefined
                      }
                      onClick={() => {
                        const targetConnectionId = selectedConnection.id;
                        setDiscoveryErrorState(null);
                        triggerDiscovery.mutate(undefined, {
                          onError: (err) => {
                            setDiscoveryErrorState({
                              connectionId: targetConnectionId,
                              message: `Snapshot discovery failed: ${errorMessage(
                                err,
                                'Unable to queue discovery scan.',
                              )}`,
                            });
                          },
                        });
                      }}
                      icon={<RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
                    >
                      {activeDiscoveryJob ? 'Discovery in progress…' : 'Discover Snapshots'}
                    </ActionButton>
                  )}
                </div>

                {discoveryError && (
                  <div
                    role="alert"
                    data-testid="wizard-discovery-error"
                    className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-900"
                  >
                    <CircleExclamationPoint
                      className="mt-0.5 h-4 w-4 shrink-0 text-rose-600"
                      aria-hidden="true"
                    />
                    <p className="font-medium wrap-break-word">{discoveryError}</p>
                  </div>
                )}

                <AsyncSection
                  isLoading={snapshotsQuery.isLoading}
                  error={
                    snapshotsQuery.isError && snapshots.length === 0 ? snapshotsQuery.error : null
                  }
                  isEmpty={snapshots.length === 0}
                  onRetry={() => void snapshotsQuery.refetch()}
                  isRetrying={snapshotsQuery.isFetching}
                  loadingVariant="compact"
                  loadingCount={2}
                  loadingLabel="Loading discovered snapshots…"
                  errorTitle="Unable to load discovered snapshots"
                  errorTestId="wizard-snapshots-error"
                  errorCompact
                  empty={
                    <p className="text-[11px] text-slate-600">
                      {activeDiscoveryJob
                        ? 'Discovery scan is running. Snapshots will appear automatically when ready.'
                        : 'No snapshots discovered yet for this source. You can still continue and select an existing policy.'}
                    </p>
                  }
                >
                  <label className="block max-w-md">
                    <span className="font-medium text-slate-700">Active snapshot</span>
                    <Select
                      value={effectiveSnapshot?.id ?? ''}
                      onChange={(e) => commitState({ snapshotId: e.target.value || null })}
                      className="mt-1 w-full rounded-md px-2 py-1"
                    >
                      {snapshots.map((snap) => (
                        <option key={snap.id} value={snap.id}>
                          {snap.database_name ?? snap.snapshot_key} ({snap.discovered_at})
                        </option>
                      ))}
                    </Select>
                  </label>
                </AsyncSection>
              </div>
            )}
          </div>
        )}

        {/* STEP 2: Target Sink */}
        {wizardState.activeStep === 2 && (
          <div className="space-y-4" data-testid="wizard-step-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3
                  ref={stepHeadingRef}
                  tabIndex={-1}
                  className="text-base font-semibold text-slate-900 focus-ring-visible"
                >
                  2. Select or register a target sink
                </h3>
                <p className="text-xs text-slate-600 mt-0.5">
                  Choose an existing ClickHouse or Apache Iceberg destination, or register and test
                  a new sink inline.
                </p>
              </div>
              {canManageConnections && (
                <OutlinedButton
                  size="sm"
                  onClick={() => {
                    setShowNewSinkForm((prev) => !prev);
                    setSinkFormError(null);
                  }}
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  {showNewSinkForm ? 'Cancel new sink' : 'Register new sink'}
                </OutlinedButton>
              )}
            </div>

            {!canManageConnections && (
              <div
                role="note"
                className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-700 flex flex-wrap items-center justify-between gap-3"
              >
                <span>{formatRbacRequirement('connections:manage', 'register target sinks')}</span>
                <OutlinedButton
                  size="sm"
                  onClick={() =>
                    void handleCopyText(buildWizardHandoffUrl(2), handoffCopy.copy, 'Handoff link')
                  }
                >
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  {handoffCopy.status === 'copied' ? 'Handoff link copied' : 'Copy handoff link'}
                </OutlinedButton>
              </div>
            )}

            {showNewSinkForm && canManageConnections && (
              <form
                onSubmit={handleCreateNewSink}
                noValidate
                aria-label="Register new sink"
                className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-4 text-xs"
              >
                <LazyWizardFormFields
                  loader={SinkStructuredFields}
                  title="Unable to load sink editor."
                  loadingLabel="Loading sink fields…"
                >
                  <SinkStructuredFields
                    idPrefix="wizard-sink"
                    value={sinkForm}
                    onChange={setSinkForm}
                    fieldErrors={sinkFieldErrors}
                    canReadKeys={canReadCredentialKeys}
                    canManageKeys={canManageKeys}
                    keys={keys}
                    onCreateSecret={() => openSecretDialog('sink')}
                    onCreateSshTunnelSecret={() => openSecretDialog('sink-ssh')}
                  />
                </LazyWizardFormFields>
                {sinkTestResult && (
                  <TestResultBox
                    result={sinkTestResult}
                    onDismiss={() => setSinkTestResult(null)}
                  />
                )}
                <FormErrorSummary error={sinkFormError} />
                <div className="flex flex-wrap items-center gap-2">
                  <ActionButton
                    tone="outlined"
                    size="sm"
                    pending={testSink.isPending}
                    pendingLabel="Testing…"
                    onClick={handleTestNewSink}
                  >
                    Test Sink
                  </ActionButton>
                  <ActionButton
                    type="submit"
                    size="sm"
                    pending={createSink.isPending}
                    pendingLabel="Registering…"
                  >
                    Register Sink
                  </ActionButton>
                </div>
              </form>
            )}

            <AsyncSection
              isLoading={sinksQuery.isLoading}
              error={sinksQuery.isError && sinks.length === 0 ? sinksQuery.error : null}
              isEmpty={sinks.length === 0}
              onRetry={() => void sinksQuery.refetch()}
              isRetrying={sinksQuery.isFetching}
              loadingVariant="cards"
              loadingCount={2}
              loadingLabel="Loading target sinks…"
              errorTitle="Unable to load target sinks"
              errorTestId="wizard-sinks-error"
              empty={
                <div className="rounded-lg border border-dashed border-slate-300 p-5 text-center text-xs text-slate-600 space-y-2">
                  <p className="font-medium text-slate-800">No target sinks registered yet.</p>
                  {canManageConnections && !showNewSinkForm && (
                    <ActionButton size="sm" onClick={() => setShowNewSinkForm(true)}>
                      Register your first sink
                    </ActionButton>
                  )}
                </div>
              }
            >
              <div
                className="grid grid-cols-1 sm:grid-cols-2 gap-3"
                role="radiogroup"
                aria-label="Target sinks"
              >
                {sinks.map((sink, index) => {
                  const selected = sink.id === wizardState.sinkId;
                  const hasSelected = sinks.some((s) => s.id === wizardState.sinkId);
                  return (
                    <button
                      key={sink.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      tabIndex={selected || (!hasSelected && index === 0) ? 0 : -1}
                      onClick={() => commitState({ sinkId: sink.id })}
                      onKeyDown={(e) =>
                        handleRadioGroupKeyDown(e, sinks, index, (next) =>
                          commitState({ sinkId: next.id }),
                        )
                      }
                      className={`text-left rounded-lg border p-3.5 text-xs transition-colors cursor-pointer ${
                        selected
                          ? 'border-indigo-600 bg-indigo-50/70 text-slate-900'
                          : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-800'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900">{sink.name}</span>
                        <span className="inline-flex items-center rounded-lg bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-700">
                          {sink.kind}
                        </span>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-500 font-mono truncate">
                        {sink.id}
                      </p>
                    </button>
                  );
                })}
              </div>
            </AsyncSection>
          </div>
        )}

        {/* STEP 3: Tables & Policy */}
        {wizardState.activeStep === 3 && (
          <div className="space-y-4" data-testid="wizard-step-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3
                  ref={stepHeadingRef}
                  tabIndex={-1}
                  className="text-base font-semibold text-slate-900 focus-ring-visible"
                >
                  3. Tables &amp; de-identification policy
                </h3>
                <p className="text-xs text-slate-600 mt-0.5">
                  Select an existing approved policy version or review detected PHI/secret
                  classifications and create a deny-by-default draft inline.
                </p>
              </div>
              <div
                role="group"
                aria-label="Policy mode"
                className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-xs"
              >
                <button
                  type="button"
                  aria-pressed={policyMode === 'existing'}
                  onClick={() => setPolicyModeOverride('existing')}
                  className={`px-3 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                    policyMode === 'existing'
                      ? 'bg-white text-indigo-800 border border-slate-200'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Existing policy ({matchingPolicies.length})
                </button>
                <button
                  type="button"
                  aria-pressed={policyMode === 'create'}
                  onClick={() => setPolicyModeOverride('create')}
                  className={`px-3 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                    policyMode === 'create'
                      ? 'bg-white text-indigo-800 border border-slate-200'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  New deny-by-default draft
                </button>
              </div>
            </div>

            {policyMode === 'existing' ? (
              <div className="space-y-3">
                <AsyncSection
                  isLoading={policiesQuery.isLoading}
                  error={
                    policiesQuery.isError && matchingPolicies.length === 0
                      ? policiesQuery.error
                      : null
                  }
                  isEmpty={matchingPolicies.length === 0}
                  onRetry={() => void policiesQuery.refetch()}
                  isRetrying={policiesQuery.isFetching}
                  loadingVariant="list"
                  loadingCount={2}
                  loadingLabel="Loading matching policies…"
                  errorTitle="Unable to load matching policies"
                  errorTestId="wizard-policies-error"
                  empty={
                    <div className="rounded-lg border border-dashed border-slate-300 p-5 text-center text-xs text-slate-600 space-y-2">
                      <p className="font-medium text-slate-800">
                        No existing policies match this source and sink pair.
                      </p>
                      {canAuthorPolicies ? (
                        <ActionButton size="sm" onClick={() => setPolicyModeOverride('create')}>
                          Create deny-by-default policy draft
                        </ActionButton>
                      ) : (
                        <p className="text-slate-600">
                          {formatRbacRequirement('policies:author', 'author a new policy')}
                        </p>
                      )}
                    </div>
                  }
                >
                  <div className="space-y-2" role="radiogroup" aria-label="Matching policies">
                    {matchingPolicies.map((pol, index) => {
                      const selected = pol.id === wizardState.policyId;
                      const hasSelected = matchingPolicies.some(
                        (p) => p.id === wizardState.policyId,
                      );
                      const hasApproved = pol.latest_approved_version != null;
                      return (
                        <button
                          key={pol.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          tabIndex={selected || (!hasSelected && index === 0) ? 0 : -1}
                          onClick={() => handleSelectExistingPolicy(pol)}
                          onKeyDown={(e) =>
                            handleRadioGroupKeyDown(
                              e,
                              matchingPolicies,
                              index,
                              handleSelectExistingPolicy,
                            )
                          }
                          className={`w-full text-left rounded-lg border p-3.5 text-xs transition-colors cursor-pointer ${
                            selected
                              ? 'border-indigo-600 bg-indigo-50/70'
                              : 'border-slate-200 bg-white hover:bg-slate-50'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="font-semibold text-slate-900">{pol.name}</div>
                            <div className="flex items-center gap-2">
                              <span className="inline-flex items-center rounded-lg bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-700">
                                {pol.environment}
                              </span>
                              {hasApproved ? (
                                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
                                  <Check className="h-3 w-3" aria-hidden="true" />
                                  Approved v{pol.latest_approved_version}
                                </span>
                              ) : (
                                <span className="inline-flex items-center rounded-full bg-amber-50 border border-amber-200 px-2 py-0.5 text-[11px] font-medium text-amber-800">
                                  {formatPolicyStateLabel(pol.latest_version_state ?? null)}
                                </span>
                              )}
                            </div>
                          </div>
                          {pol.description && (
                            <p className="mt-1 text-[11px] text-slate-600">{pol.description}</p>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </AsyncSection>
              </div>
            ) : (
              <div className="space-y-4">
                {!canAuthorPolicies ? (
                  <div
                    role="note"
                    className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-xs text-amber-900 space-y-2.5"
                  >
                    <p className="font-medium">
                      {formatRbacRequirement('policies:author', 'author new policy drafts')}
                    </p>
                    <p className="text-amber-800">
                      Share this wizard link with a Data Steward or Admin to author and submit the
                      policy draft, or switch to the Existing policy tab to pick an already approved
                      policy.
                    </p>
                    <OutlinedButton
                      size="sm"
                      onClick={() =>
                        void handleCopyText(
                          buildWizardHandoffUrl(3),
                          handoffCopy.copy,
                          'Handoff link',
                        )
                      }
                    >
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                      {handoffCopy.status === 'copied'
                        ? 'Handoff link copied'
                        : 'Copy handoff link'}
                    </OutlinedButton>
                  </div>
                ) : (
                  <form
                    onSubmit={(e) => void handleCreatePolicyDraft(e)}
                    noValidate
                    aria-label="Create deny-by-default policy draft"
                    className="space-y-4 text-xs"
                  >
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <FormField id="wizard-policy-name" label="Policy name">
                        {(fieldProps) => (
                          <TextInput
                            {...fieldProps}
                            value={draftPolicyName}
                            onChange={(e) => setDraftPolicyName(e.target.value)}
                            placeholder={
                              selectedConnection && selectedSink
                                ? `${selectedConnection.name} De-ID`
                                : 'Lower-Env Clinical De-ID'
                            }
                            className="w-full rounded-md px-2.5 py-1.5"
                          />
                        )}
                      </FormField>
                      <label className="block">
                        <span className="font-medium text-slate-700">Environment</span>
                        <Select
                          value={draftPolicyEnv}
                          onChange={(e) => setDraftPolicyEnv(e.target.value as PolicyEnvironment)}
                          className="mt-1 w-full rounded-md px-2 py-1.5"
                        >
                          <option value="lower-env">lower-env (strict PHI/secret guards)</option>
                          <option value="prod-analytics">prod-analytics</option>
                        </Select>
                      </label>
                      <label className="block">
                        <span className="font-medium text-slate-700">Target mode</span>
                        <Select
                          value={draftPolicyTargetMode}
                          onChange={(e) => setDraftPolicyTargetMode(e.target.value as TargetMode)}
                          className="mt-1 w-full rounded-md px-2 py-1.5"
                        >
                          <option value="lake">lake (governed analytics)</option>
                          <option value="raw">raw (de-identified mirror)</option>
                        </Select>
                      </label>
                    </div>

                    {/* Classification completeness status (prevents PHI leak on >100 suggestions) */}
                    {effectiveSnapshot?.id && classificationsFailed && (
                      <div
                        role="alert"
                        className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-900 flex flex-wrap items-center justify-between gap-2"
                      >
                        <span>
                          Unable to load all classification suggestions. Retry before generating a
                          deny-by-default policy draft so detected PHI/secrets are never missed.
                        </span>
                        <OutlinedButton
                          size="sm"
                          onClick={() => void classificationsQuery.refetch()}
                        >
                          Retry classifications
                        </OutlinedButton>
                      </div>
                    )}
                    <LoadingStatus
                      active={Boolean(
                        effectiveSnapshot?.id &&
                        !classificationsFailed &&
                        (classificationsQuery.isLoading ||
                          isFetchingMoreClassifications ||
                          hasMoreClassifications),
                      )}
                      className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs text-slate-700"
                    >
                      <LoaderCircle
                        className="h-3.5 w-3.5 animate-spin text-indigo-600"
                        aria-hidden="true"
                      />
                      <span>
                        Loading all classification suggestions ({classifications.length} loaded so
                        far)…
                      </span>
                    </LoadingStatus>

                    {/* Inline PHI / Secret classification review */}
                    {pendingClassifications.length > 0 && (
                      <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-3.5 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div
                            id={pendingClassificationsHeadingId}
                            className="font-semibold text-amber-900"
                          >
                            Detected PHI &amp; secret classifications (
                            {pendingClassifications.length} pending review)
                          </div>
                          {!canReviewClassifications && (
                            <span className="text-[11px] text-amber-800">
                              {formatRbacRequirement(
                                'classifications:review',
                                'review classification suggestions',
                              )}
                            </span>
                          )}
                        </div>
                        {classificationReviewError && (
                          <div
                            role="alert"
                            data-testid="wizard-classification-review-error"
                            className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-900"
                          >
                            <CircleExclamationPoint
                              className="mt-0.5 h-4 w-4 shrink-0 text-rose-600"
                              aria-hidden="true"
                            />
                            <p className="font-medium wrap-break-word">
                              {classificationReviewError}
                            </p>
                          </div>
                        )}
                        <ScrollableRegion
                          axis="y"
                          ariaLabelledBy={pendingClassificationsHeadingId}
                          className="max-h-40"
                        >
                          <ul className="space-y-1.5">
                            {pendingClassifications.slice(0, 8).map((item, itemIndex) => (
                              <li
                                key={item.id}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-200/80 bg-white px-2.5 py-1.5"
                              >
                                <div className="flex items-center gap-2 min-w-0">
                                  <span className="font-mono text-slate-900 truncate">
                                    {item.table_ref}.{item.column_name}
                                  </span>
                                  <ClassificationBadge label={item.suggested_label} />
                                </div>
                                {canReviewClassifications && (
                                  <div className="flex items-center gap-1.5">
                                    <OutlinedButton
                                      ref={getClassificationItemRef(itemIndex)}
                                      size="sm"
                                      pending={reviewClassifications.isPending}
                                      onClick={() => {
                                        const itemLabel = `${item.column_name} (${item.table_ref})`;
                                        const targetSnapshotId = effectiveSnapshot?.id ?? null;
                                        setClassificationReviewErrorState(null);
                                        armClassificationRemovalFocus(itemIndex);
                                        reviewClassifications.mutate(
                                          [
                                            {
                                              suggestionId: item.id,
                                              body: {
                                                decision: 'accept',
                                                label: item.suggested_label,
                                              },
                                            },
                                          ],
                                          {
                                            onSuccess: (result) => {
                                              if (result.failures.length > 0) {
                                                const first = result.failures[0]!;
                                                const suffix =
                                                  result.failures.length > 1
                                                    ? ` (+${result.failures.length - 1} more)`
                                                    : '';
                                                setClassificationReviewErrorState({
                                                  snapshotId: targetSnapshotId,
                                                  message: `Failed to review ${itemLabel}: ${errorMessage(
                                                    first.error,
                                                    'Unable to save classification review.',
                                                  )}${suffix}`,
                                                });
                                              }
                                            },
                                            onError: (err) => {
                                              setClassificationReviewErrorState({
                                                snapshotId: targetSnapshotId,
                                                message: `Failed to review ${itemLabel}: ${errorMessage(
                                                  err,
                                                  'Unable to save classification review.',
                                                )}`,
                                              });
                                            },
                                          },
                                        );
                                      }}
                                    >
                                      Accept
                                    </OutlinedButton>
                                    <OutlinedButton
                                      size="sm"
                                      pending={reviewClassifications.isPending}
                                      onClick={() => {
                                        const itemLabel = `${item.column_name} (${item.table_ref})`;
                                        const targetSnapshotId = effectiveSnapshot?.id ?? null;
                                        setClassificationReviewErrorState(null);
                                        armClassificationRemovalFocus(itemIndex);
                                        reviewClassifications.mutate(
                                          [
                                            {
                                              suggestionId: item.id,
                                              body: { decision: 'reject' },
                                            },
                                          ],
                                          {
                                            onSuccess: (result) => {
                                              if (result.failures.length > 0) {
                                                const first = result.failures[0]!;
                                                const suffix =
                                                  result.failures.length > 1
                                                    ? ` (+${result.failures.length - 1} more)`
                                                    : '';
                                                setClassificationReviewErrorState({
                                                  snapshotId: targetSnapshotId,
                                                  message: `Failed to review ${itemLabel}: ${errorMessage(
                                                    first.error,
                                                    'Unable to save classification review.',
                                                  )}${suffix}`,
                                                });
                                              }
                                            },
                                            onError: (err) => {
                                              setClassificationReviewErrorState({
                                                snapshotId: targetSnapshotId,
                                                message: `Failed to review ${itemLabel}: ${errorMessage(
                                                  err,
                                                  'Unable to save classification review.',
                                                )}`,
                                              });
                                            },
                                          },
                                        );
                                      }}
                                    >
                                      Reject
                                    </OutlinedButton>
                                  </div>
                                )}
                              </li>
                            ))}
                          </ul>
                        </ScrollableRegion>
                        {pendingClassifications.length > 8 && (
                          <p className="text-[11px] text-amber-900">
                            +{pendingClassifications.length - 8} more pending classifications (all{' '}
                            {classifications.length} loaded classifications are applied to the
                            deny-by-default draft).
                          </p>
                        )}
                      </div>
                    )}

                    {/* Discovered tables allow-list */}
                    <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5">
                      <CheckboxGroup
                        legend={`Tables to allow-list (${selectedEligibleCount} of ${eligibleTables.length})`}
                        legendClassName="font-semibold text-slate-900"
                        aria-describedby={
                          !isCatalogLoading &&
                          !isCatalogError &&
                          eligibleTables.length > 0 &&
                          selectedEligibleCount === 0
                            ? allowListWarningId
                            : undefined
                        }
                        className="space-y-2.5"
                        header={
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[11px] text-slate-500">
                              Deny-by-default: unselected tables are never decoded or emitted.
                            </span>
                            {!isCatalogLoading && !isCatalogError && eligibleTables.length > 0 && (
                              <div className="inline-flex items-center gap-1.5">
                                <OutlinedButton
                                  ref={selectAllTablesRef}
                                  size="sm"
                                  onClick={() => setSelectedTableKeys(new Set(eligibleTableKeys))}
                                >
                                  Select all
                                </OutlinedButton>
                                {selectedEligibleCount > 0 && (
                                  <OutlinedButton
                                    size="sm"
                                    onClick={() => {
                                      armClearTablesFocusRestore();
                                      setSelectedTableKeys(new Set());
                                    }}
                                  >
                                    Clear
                                  </OutlinedButton>
                                )}
                              </div>
                            )}
                          </div>
                        }
                      >
                        <LiveStatusRegion
                          id={allowListWarningId}
                          tone="warning"
                          variant="inline"
                          message={
                            !isCatalogLoading &&
                            !isCatalogError &&
                            eligibleTables.length > 0 &&
                            selectedEligibleCount === 0
                              ? 'Select at least one table to explicitly allow-list in this deny-by-default draft.'
                              : null
                          }
                          fallbackToMainContent={false}
                          className="text-[11px] text-amber-800"
                        />
                        <LoadingStatus
                          active={isCatalogLoading}
                          className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 text-xs text-slate-700"
                        >
                          <LoaderCircle
                            className="h-3.5 w-3.5 animate-spin text-indigo-600"
                            aria-hidden="true"
                          />
                          <span>Loading discovered tables for this snapshot…</span>
                        </LoadingStatus>
                        {isCatalogLoading ? null : isCatalogError ? (
                          <QueryErrorBanner
                            title={
                              snapshotsQuery.isError && !catalogQuery.isError
                                ? 'Unable to load snapshots'
                                : 'Unable to load discovered tables'
                            }
                            error={
                              snapshotsQuery.isError && !catalogQuery.isError
                                ? snapshotsQuery.error
                                : catalogQuery.error
                            }
                            onRetry={() => {
                              if (snapshotsQuery.isError) void snapshotsQuery.refetch();
                              if (catalogQuery.isError) void catalogQuery.refetch();
                            }}
                            isRetrying={snapshotsQuery.isFetching || catalogQuery.isFetching}
                            testId="wizard-catalog-error"
                          />
                        ) : catalogTables.length === 0 ? (
                          <div className="rounded-lg border border-amber-200 bg-amber-50/80 p-4">
                            <div className="flex items-start gap-2.5">
                              <TriangleExclamationPoint
                                className="h-4 w-4 text-amber-700 mt-0.5 shrink-0"
                                aria-hidden="true"
                              />
                              <div className="flex-1 min-w-0 space-y-2.5">
                                <div>
                                  <p className="font-semibold text-amber-950">
                                    Snapshot discovery required for a new policy draft
                                  </p>
                                  <p className="text-amber-900 mt-1">
                                    Run snapshot discovery to load tables with supported columns
                                    before creating a new deny-by-default draft, or switch to an
                                    existing policy.
                                  </p>
                                </div>
                                <div className="flex flex-wrap items-center gap-2">
                                  {canManageConnections && (
                                    <ActionButton
                                      tone="outlined"
                                      size="sm"
                                      pending={triggerDiscovery.isPending}
                                      pendingLabel="Scanning…"
                                      disabled={!selectedConnection || Boolean(activeDiscoveryJob)}
                                      disabledReason={
                                        activeDiscoveryJob
                                          ? 'A snapshot discovery scan is already running for this source.'
                                          : !selectedConnection
                                            ? 'Select a source connection on Step 1 first.'
                                            : undefined
                                      }
                                      onClick={() => {
                                        if (!selectedConnection) return;
                                        const targetConnectionId = selectedConnection.id;
                                        setDiscoveryErrorState(null);
                                        triggerDiscovery.mutate(undefined, {
                                          onError: (err) => {
                                            setDiscoveryErrorState({
                                              connectionId: targetConnectionId,
                                              message: `Snapshot discovery failed: ${errorMessage(
                                                err,
                                                'Unable to start snapshot discovery.',
                                              )}`,
                                            });
                                          },
                                        });
                                      }}
                                      icon={
                                        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                                      }
                                    >
                                      {activeDiscoveryJob
                                        ? 'Discovery in progress…'
                                        : 'Discover Snapshots'}
                                    </ActionButton>
                                  )}
                                  <OutlinedButton
                                    size="sm"
                                    onClick={() => commitState({ activeStep: 1 })}
                                  >
                                    Back to Step 1
                                  </OutlinedButton>
                                </div>
                                {discoveryError && (
                                  <div
                                    role="alert"
                                    data-testid="wizard-discovery-error"
                                    className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-900"
                                  >
                                    <CircleExclamationPoint
                                      className="mt-0.5 h-4 w-4 shrink-0 text-rose-600"
                                      aria-hidden="true"
                                    />
                                    <p className="font-medium wrap-break-word">{discoveryError}</p>
                                  </div>
                                )}
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-2.5">
                            {eligibleTables.length === 0 && (
                              <div className="rounded-lg border border-amber-200 bg-amber-50/80 p-3.5">
                                <div className="flex items-start gap-2.5">
                                  <TriangleExclamationPoint
                                    className="h-4 w-4 text-amber-700 mt-0.5 shrink-0"
                                    aria-hidden="true"
                                  />
                                  <div className="flex-1 min-w-0 space-y-2">
                                    <div>
                                      <p className="font-semibold text-amber-950">
                                        No tables with supported columns discovered
                                      </p>
                                      <p className="text-amber-900 mt-0.5">
                                        At least one discovered table with a supported column is
                                        required to create a new deny-by-default draft, or switch to
                                        an existing policy.
                                      </p>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2">
                                      {canManageConnections && (
                                        <ActionButton
                                          tone="outlined"
                                          size="sm"
                                          pending={triggerDiscovery.isPending}
                                          pendingLabel="Scanning…"
                                          disabled={
                                            !selectedConnection || Boolean(activeDiscoveryJob)
                                          }
                                          disabledReason={
                                            activeDiscoveryJob
                                              ? 'A snapshot discovery scan is already running for this source.'
                                              : !selectedConnection
                                                ? 'Select a source connection on Step 1 first.'
                                                : undefined
                                          }
                                          onClick={() => {
                                            if (!selectedConnection) return;
                                            const targetConnectionId = selectedConnection.id;
                                            setDiscoveryErrorState(null);
                                            triggerDiscovery.mutate(undefined, {
                                              onError: (err) => {
                                                setDiscoveryErrorState({
                                                  connectionId: targetConnectionId,
                                                  message: `Snapshot discovery failed: ${errorMessage(
                                                    err,
                                                    'Unable to start snapshot discovery.',
                                                  )}`,
                                                });
                                              },
                                            });
                                          }}
                                          icon={
                                            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                                          }
                                        >
                                          {activeDiscoveryJob
                                            ? 'Discovery in progress…'
                                            : 'Discover Snapshots'}
                                        </ActionButton>
                                      )}
                                      <OutlinedButton
                                        size="sm"
                                        onClick={() => commitState({ activeStep: 1 })}
                                      >
                                        Back to Step 1
                                      </OutlinedButton>
                                    </div>
                                    {discoveryError && (
                                      <div
                                        role="alert"
                                        data-testid="wizard-discovery-error"
                                        className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-900"
                                      >
                                        <CircleExclamationPoint
                                          className="mt-0.5 h-4 w-4 shrink-0 text-rose-600"
                                          aria-hidden="true"
                                        />
                                        <p className="font-medium wrap-break-word">
                                          {discoveryError}
                                        </p>
                                      </div>
                                    )}
                                  </div>
                                </div>
                              </div>
                            )}
                            <ScrollableRegion
                              axis="y"
                              ariaLabel="Discovered tables allow-list"
                              className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-48"
                            >
                              {catalogTables.map((table) => {
                                const key = tableKey(table.schema_name, table.table_name);
                                const eligible = isTableEligibleForPolicyDraft(table);
                                const supportedCount = table.columns.filter(
                                  (col) => !col.unsupported_reason,
                                ).length;
                                const checked = eligible && selectedTableKeys.has(key);
                                return (
                                  <label
                                    key={key}
                                    className={`flex items-center gap-2 rounded-md border px-2.5 py-2 ${
                                      eligible
                                        ? 'border-slate-200 bg-white cursor-pointer'
                                        : 'border-slate-200 bg-slate-100/80 text-slate-500 cursor-not-allowed'
                                    }`}
                                  >
                                    <Checkbox
                                      checked={checked}
                                      disabled={!eligible}
                                      onChange={() => {
                                        if (!eligible) return;
                                        setSelectedTableKeys((prev) => {
                                          const next = new Set(prev);
                                          if (next.has(key)) next.delete(key);
                                          else next.add(key);
                                          return next;
                                        });
                                      }}
                                    />
                                    <span
                                      className={`font-mono truncate ${
                                        eligible ? 'text-slate-900' : 'text-slate-500'
                                      }`}
                                    >
                                      {key}
                                    </span>
                                    <span className="ml-auto shrink-0 text-[11px] text-slate-500">
                                      {!eligible
                                        ? 'No supported columns'
                                        : supportedCount === table.columns.length
                                          ? `${table.columns.length} cols`
                                          : `${supportedCount}/${table.columns.length} supported`}
                                    </span>
                                  </label>
                                );
                              })}
                            </ScrollableRegion>
                          </div>
                        )}
                      </CheckboxGroup>
                    </div>

                    <FormErrorSummary error={policyCreateError} />

                    <div className="space-y-1.5">
                      <ActionButton
                        ref={createPolicyDraftButtonRef}
                        type="submit"
                        disabled={Boolean(createDraftDisabledReason)}
                        disabledReason={createDraftDisabledReason}
                        pending={creatingPolicyDraft}
                        pendingLabel="Creating policy draft…"
                        icon={<ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />}
                      >
                        Create Policy Draft &amp; Continue
                      </ActionButton>
                      {createDraftDisabledReason && (
                        <p aria-hidden="true" className="text-[11px] text-slate-600">
                          {createDraftDisabledReason}
                        </p>
                      )}
                    </div>
                  </form>
                )}
              </div>
            )}
          </div>
        )}

        {/* STEP 4: Approval Handoff (matches approved Stitch design mockup) */}
        {wizardState.activeStep === 4 && (
          <div className="space-y-4" data-testid="wizard-step-4">
            <LoadingStatus
              active={
                !(allVersionsQuery.isError && allVersions.length === 0) &&
                allVersionsQuery.isLoading &&
                !selectedVersionSummary &&
                !isSelectedVersionApproved
              }
              className="rounded-xl border border-slate-200 bg-slate-50/70 p-6 text-xs text-slate-600 flex items-center gap-2"
            >
              <RefreshCw className="h-4 w-4 animate-spin text-indigo-700" aria-hidden="true" />
              <span>Loading policy approval status…</span>
            </LoadingStatus>
            {allVersionsQuery.isError && allVersions.length === 0 ? (
              <QueryErrorBanner
                title="Unable to load policy approval status"
                error={allVersionsQuery.error}
                onRetry={() => void allVersionsQuery.refetch()}
                isRetrying={allVersionsQuery.isFetching}
                testId="wizard-policy-versions-error"
              />
            ) : allVersionsQuery.isLoading &&
              !selectedVersionSummary &&
              !isSelectedVersionApproved ? null : isSelectedVersionApproved ? (
              <div
                data-testid="approval-ready-card"
                className="rounded-xl bg-emerald-50 border border-emerald-200 p-6 space-y-3"
              >
                <div className="flex items-center gap-2 text-emerald-900">
                  <CircleCheck className="h-5 w-5 text-emerald-700 shrink-0" aria-hidden="true" />
                  <h3
                    ref={stepHeadingRef}
                    tabIndex={-1}
                    className="text-base font-semibold focus-ring-visible"
                  >
                    Policy version approved — ready for schedule
                  </h3>
                </div>
                <p className="text-xs text-emerald-900/90 leading-relaxed">
                  {selectedPolicy?.name} v{selectedVersionNumber} has passed four-eyes approval.
                  Continue to Step 5 to configure destination naming and run schedules.
                </p>
              </div>
            ) : selectedVersionSummary?.state === 'rejected' ? (
              <div
                role="alert"
                className="rounded-xl bg-rose-50 border border-rose-200 p-6 space-y-3"
              >
                <div className="flex items-center gap-2 text-rose-900">
                  <TriangleExclamationPoint
                    className="h-5 w-5 text-rose-700 shrink-0"
                    aria-hidden="true"
                  />
                  <h3
                    ref={stepHeadingRef}
                    tabIndex={-1}
                    className="text-base font-semibold focus-ring-visible"
                  >
                    Policy version was rejected
                  </h3>
                </div>
                <p className="text-xs text-rose-900/90">
                  Return to Step 3 to create a revised policy draft or select an already approved
                  policy version.
                </p>
                <OutlinedButton size="sm" onClick={() => commitState({ activeStep: 3 })}>
                  Back to Tables &amp; Policy
                </OutlinedButton>
              </div>
            ) : selectedVersionSummary?.state === 'draft' ? (
              <div
                data-testid="approval-submit-card"
                className="rounded-xl bg-indigo-50/70 border border-indigo-200 p-6 space-y-4"
              >
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="h-5 w-5 text-indigo-700 shrink-0" aria-hidden="true" />
                    <h3
                      ref={stepHeadingRef}
                      tabIndex={-1}
                      className="text-base font-semibold text-slate-900 focus-ring-visible"
                    >
                      Submit draft for peer approval
                    </h3>
                  </div>
                  <p className="text-xs text-slate-600 leading-relaxed">
                    Four-eyes governance requires submitting this draft policy version so a second
                    user with the <span className="font-semibold text-slate-800">Approver</span>{' '}
                    role can review and approve it before pipeline creation.
                  </p>
                </div>
                <FormErrorSummary error={approvalActionError} />
                {canAuthorPolicies ? (
                  <ActionButton
                    pending={submitPolicyVersion.isPending}
                    pendingLabel="Submitting…"
                    onClick={handleSubmitForApproval}
                  >
                    Submit for peer approval
                  </ActionButton>
                ) : (
                  <div className="flex flex-wrap items-center gap-3">
                    <p className="text-xs text-slate-700">
                      {formatRbacRequirement('policies:author', 'submit policy versions')}
                    </p>
                    <OutlinedButton
                      size="sm"
                      onClick={() =>
                        void handleCopyText(
                          buildWizardHandoffUrl(4),
                          handoffCopy.copy,
                          'Handoff link',
                        )
                      }
                    >
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                      {handoffCopy.status === 'copied'
                        ? 'Handoff link copied'
                        : 'Copy handoff link'}
                    </OutlinedButton>
                  </div>
                )}
              </div>
            ) : selectedVersionSummary?.state === 'in_review' ? (
              /* Pending four-eyes approval — exact Stitch mockup layout */
              <div
                data-testid="peer-approval-status-card"
                className="rounded-xl bg-indigo-50/70 border border-indigo-200 p-6 space-y-4"
              >
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
                  <div className="space-y-1.5 max-w-2xl">
                    <div className="flex items-center gap-2">
                      <Clock className="h-5 w-5 text-indigo-700 shrink-0" aria-hidden="true" />
                      <h3
                        ref={stepHeadingRef}
                        tabIndex={-1}
                        className="text-base font-semibold text-slate-900 focus-ring-visible"
                      >
                        Waiting for peer approval
                      </h3>
                    </div>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      Four-eyes governance requires a second user with the{' '}
                      <span className="font-semibold text-slate-800">Approver</span> role to sign
                      off before creating the pipeline.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      void refetchVersions();
                      void refetchPolicies();
                    }}
                    title="Check approval status now"
                    className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white border border-indigo-200 text-xs font-medium text-indigo-800 hover:bg-indigo-50/60 transition-colors shrink-0 self-start cursor-pointer"
                  >
                    <span
                      className="w-2 h-2 rounded-full bg-indigo-600 animate-pulse"
                      aria-hidden="true"
                    />
                    <span>
                      {realtimeState === 'connected'
                        ? 'Listening for approval updates'
                        : 'Checking for approval updates'}
                    </span>
                  </button>
                </div>

                {hasApprover === false && (
                  <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 flex flex-wrap items-center justify-between gap-2">
                    <span>
                      No active Approver account exists in this workspace yet.{' '}
                      {canManageUsers
                        ? 'Provision a second user with the Approver role in Users & Access.'
                        : 'Ask an Admin to provision an Approver account in Users & Access.'}
                    </span>
                    {canManageUsers && onNavigate && (
                      <OutlinedButton
                        size="sm"
                        onClick={() => onNavigate({ screen: 'users', params: {} })}
                      >
                        Open Users &amp; Access
                      </OutlinedButton>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <OutlinedButton
                    size="sm"
                    onClick={() =>
                      void handleCopyText(approvalLinkUrl, approvalCopy.copy, 'Approval link')
                    }
                  >
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    {approvalCopy.status === 'copied'
                      ? 'Approval link copied'
                      : 'Copy approval link'}
                  </OutlinedButton>
                  {onNavigate && selectedPolicy && (
                    <button
                      type="button"
                      onClick={() =>
                        onNavigate({
                          screen: 'approvals',
                          params: {
                            policyId: selectedPolicy.id,
                            ...(selectedVersionSummary?.id
                              ? { versionId: selectedVersionSummary.id }
                              : {}),
                          },
                        })
                      }
                      className="inline-flex items-center gap-1 text-xs font-medium text-indigo-800 hover:underline px-2 py-1.5 cursor-pointer"
                    >
                      <span>Open Approvals Queue</span>
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>

                {/* Inline peer approval for a second user holding policies:approve */}
                {canApprovePolicies &&
                  selectedVersionSummary.state === 'in_review' &&
                  selectedVersionSummary.author_id !== user?.id && (
                    <div className="pt-3 border-t border-indigo-200/80 space-y-2.5 text-xs">
                      <p className="font-medium text-slate-800">
                        You hold the Approver role and did not author this version. Sign off below
                        to unlock Step 5 immediately:
                      </p>
                      <div className="flex flex-wrap items-center gap-2">
                        <TextInput
                          aria-label="Approval comment"
                          value={approvalComment}
                          onChange={(e) => setApprovalComment(e.target.value)}
                          placeholder="Optional approval comment…"
                          className="flex-1 min-w-48 rounded-md px-2.5 py-1.5 bg-white"
                        />
                        <ActionButton
                          size="sm"
                          pending={policyDecision.isPending}
                          pendingLabel="Approving…"
                          onClick={handlePeerApprove}
                        >
                          Approve Policy Version
                        </ActionButton>
                      </div>
                      <FormErrorSummary error={approvalActionError} />
                    </div>
                  )}
              </div>
            ) : selectedVersionSummary?.state === 'retired' ? (
              <div
                data-testid="approval-retired-card"
                className="rounded-xl bg-slate-50 border border-slate-200 p-6 space-y-3"
              >
                <div className="flex items-center gap-2 text-slate-900">
                  <TriangleExclamationPoint
                    className="h-5 w-5 text-slate-600 shrink-0"
                    aria-hidden="true"
                  />
                  <h3
                    ref={stepHeadingRef}
                    tabIndex={-1}
                    className="text-base font-semibold focus-ring-visible"
                  >
                    Policy version is retired
                  </h3>
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  {selectedPolicy?.name} v{selectedVersionNumber} has been retired and can no longer
                  be approved or used for a new pipeline. Return to Step 3 to pick an active
                  approved version or author a new draft.
                </p>
                <OutlinedButton size="sm" onClick={() => commitState({ activeStep: 3 })}>
                  Back to Tables &amp; Policy
                </OutlinedButton>
              </div>
            ) : (
              <div
                data-testid="approval-unavailable-card"
                className="rounded-xl bg-slate-50 border border-slate-200 p-6 space-y-3"
              >
                <div className="flex items-center gap-2 text-slate-900">
                  <TriangleExclamationPoint
                    className="h-5 w-5 text-slate-600 shrink-0"
                    aria-hidden="true"
                  />
                  <h3
                    ref={stepHeadingRef}
                    tabIndex={-1}
                    className="text-base font-semibold focus-ring-visible"
                  >
                    Policy version status unavailable
                  </h3>
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  No active policy version was found for approval. Return to Step 3 to select an
                  existing policy or create a new deny-by-default draft.
                </p>
                <OutlinedButton size="sm" onClick={() => commitState({ activeStep: 3 })}>
                  Back to Tables &amp; Policy
                </OutlinedButton>
              </div>
            )}

            <LiveStatusRegion
              message={
                resumeSavedNotice
                  ? 'Progress saved. Bookmark or copy this URL to resume Step 4 once peer approval completes.'
                  : null
              }
              tone="neutral"
              icon={null}
              className="rounded-lg px-4 py-3 text-xs font-normal"
              actionSlot={
                <OutlinedButton
                  size="sm"
                  onClick={() =>
                    void handleCopyText(buildWizardHandoffUrl(4), handoffCopy.copy, 'Resume URL')
                  }
                >
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  {handoffCopy.status === 'copied' ? 'Resume URL copied' : 'Copy resume URL'}
                </OutlinedButton>
              }
            />
          </div>
        )}

        {/* STEP 5: Schedule & Pipeline */}
        {wizardState.activeStep === 5 && (
          <form
            id="wizard-step-5-form"
            onSubmit={handleCreatePipeline}
            noValidate
            aria-label="Configure schedule and create pipeline"
            className="space-y-5 text-xs"
            data-testid="wizard-step-5"
          >
            <div>
              <h3
                ref={stepHeadingRef}
                tabIndex={-1}
                className="text-base font-semibold text-slate-900 focus-ring-visible"
              >
                5. Schedule &amp; pipeline configuration
              </h3>
              <p className="text-xs text-slate-600 mt-0.5">
                Configure pipeline name, schema-drift gate, destination naming, and run schedule.
              </p>
            </div>

            {hasStep5PolicyMismatch && (
              <div
                role="alert"
                data-testid="step-5-policy-mismatch-banner"
                className="rounded-lg border border-rose-200 bg-rose-50 p-4 text-xs text-rose-900 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="flex items-start gap-2">
                  <TriangleExclamationPoint
                    className="h-4 w-4 text-rose-600 shrink-0 mt-0.5"
                    aria-hidden="true"
                  />
                  <div className="space-y-0.5">
                    <p className="font-semibold text-rose-900">
                      Policy does not match selected source and target sink
                    </p>
                    <p className="text-rose-800">
                      {!selectedConnection || !selectedSink
                        ? 'Select both a source connection and a target sink, then choose a matching approved policy on Step 3 before creating a pipeline.'
                        : 'The current policy is missing or scoped to a different source and target sink. Return to Step 3 to select or create a matching approved policy.'}
                    </p>
                  </div>
                </div>
                <OutlinedButton size="sm" onClick={() => commitState({ activeStep: 3 })}>
                  Back to Tables &amp; Policy
                </OutlinedButton>
              </div>
            )}

            {!canManagePipelines && (
              <div
                role="note"
                className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-xs text-amber-900 flex flex-wrap items-center justify-between gap-3"
              >
                <span>{formatRbacRequirement('pipelines:manage', 'create pipelines')}</span>
                <OutlinedButton
                  size="sm"
                  onClick={() =>
                    void handleCopyText(buildWizardHandoffUrl(5), handoffCopy.copy, 'Handoff link')
                  }
                >
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  {handoffCopy.status === 'copied' ? 'Handoff link copied' : 'Copy handoff link'}
                </OutlinedButton>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <FormField id="wizard-pipeline-name" label="Pipeline name">
                {(fieldProps) => (
                  <TextInput
                    {...fieldProps}
                    required
                    value={resolvedPipelineName}
                    onChange={(e) => {
                      setPipelineNameTouched(true);
                      setPipelineNameInput(e.target.value);
                      commitState({ pipelineName: e.target.value });
                    }}
                    className="w-full rounded-md px-2.5 py-1.5"
                  />
                )}
              </FormField>

              <label className="block">
                <span className="font-medium text-slate-700">Schema-drift gate</span>
                <Select
                  value={driftPolicy}
                  onChange={(e) => setDriftPolicy(e.target.value as DriftPolicy | '')}
                  className="mt-1 w-full rounded-md px-2.5 py-1.5"
                >
                  <option value="">
                    Environment default (
                    {selectedPolicy?.environment === 'lower-env' ? 'Block breaking' : 'Warn only'})
                  </option>
                  {DRIFT_POLICY_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </Select>
              </label>
            </div>

            {/* Destination Naming */}
            <LazyWizardFormFields
              loader={DestinationNamingSection}
              title="Unable to load destination naming options."
              loadingLabel="Loading destination naming…"
            >
              <DestinationNamingSection
                idPrefix="wizard-pipeline"
                sink={selectedSink}
                expectedSinkId={selectedSink?.id ?? null}
                isSinkLoading={sinksQuery.isLoading}
                sinkError={sinksQuery.error}
                tables={policyTables}
                draft={namingDraft}
                onChange={(next) => {
                  setNamingModeOverride(next.mode);
                  setNamingFormat(next.format);
                  setTablePrefix(next.tablePrefix);
                  setPipelineCreateError(null);
                }}
                includeMetadataColumns={includeMetadataColumns}
                onIncludeMetadataColumnsChange={(next) => {
                  setIncludeMetadataColumns(next);
                  setPipelineCreateError(null);
                }}
                otherPipelines={allPipelines}
                isPipelinesLoading={pipelinesQuery.isLoading}
                pipelinesError={pipelinesQuery.error}
                policyTablesByKey={siblingPolicyTables.policyTablesByKey}
                isTablesLoading={policyVersionDetailQuery.isLoading}
                tablesError={policyVersionDetailQuery.error}
                isSiblingTablesLoading={siblingPolicyTables.isLoading}
                siblingTablesError={siblingPolicyTables.error}
                onRetry={() => {
                  if (sinksQuery.error) void sinksQuery.refetch();
                  if (pipelinesQuery.error) void pipelinesQuery.refetch();
                  if (policyVersionDetailQuery.error) void policyVersionDetailQuery.refetch();
                }}
                isRetrying={
                  sinksQuery.isFetching ||
                  pipelinesQuery.isFetching ||
                  policyVersionDetailQuery.isFetching
                }
                disabled={createPipeline.isPending}
              />
            </LazyWizardFormFields>

            {/* Schedule rows */}
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h4 className="font-semibold text-slate-900">Sync schedules</h4>
                  <p className="text-[11px] text-slate-600">
                    Run manually on demand or configure one or more cron schedules.
                  </p>
                </div>
                <OutlinedButton
                  ref={addScheduleButtonRef}
                  size="sm"
                  onClick={() =>
                    setScheduleRows((prev) => [
                      ...prev,
                      {
                        id: `row-${Date.now()}`,
                        label: `Schedule ${prev.length + 1}`,
                        mode: 'scheduled',
                        cron: DEFAULT_PRESET_CRON,
                        timezone: 'UTC',
                        enabled: true,
                      },
                    ])
                  }
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  Add schedule
                </OutlinedButton>
              </div>

              <div className="space-y-2.5">
                {scheduleRows.map((row, rowIndex) => {
                  const rowErr = scheduleErrors[row.id];
                  const rowErrorId = `wizard-schedule-cron-error-${row.id}`;
                  const rowNumber = rowIndex + 1;
                  const multiRow = scheduleRows.length > 1;
                  return (
                    <div
                      key={row.id}
                      className="rounded-lg border border-slate-200 bg-white p-3 grid grid-cols-1 sm:grid-cols-4 gap-2.5 items-end"
                    >
                      <label className="block">
                        <span className="font-medium text-slate-700">
                          {multiRow ? `Schedule ${rowNumber} mode` : 'Mode'}
                        </span>
                        <Select
                          value={row.mode}
                          onChange={(e) =>
                            setScheduleRows((prev) =>
                              prev.map((r) =>
                                r.id === row.id
                                  ? { ...r, mode: e.target.value as 'manual' | 'scheduled' }
                                  : r,
                              ),
                            )
                          }
                          className="mt-1 w-full rounded-md px-2 py-1"
                        >
                          <option value="manual">Manual only</option>
                          <option value="scheduled">Scheduled (cron)</option>
                        </Select>
                      </label>

                      {row.mode === 'scheduled' && (
                        <>
                          <label className="block">
                            <span className="font-medium text-slate-700">
                              {multiRow
                                ? `Schedule ${rowNumber} cron expression`
                                : 'Cron expression'}
                            </span>
                            <TextInput
                              value={row.cron}
                              aria-invalid={rowErr ? true : undefined}
                              aria-describedby={rowErr ? rowErrorId : undefined}
                              onChange={(e) =>
                                setScheduleRows((prev) =>
                                  prev.map((r) =>
                                    r.id === row.id ? { ...r, cron: e.target.value } : r,
                                  ),
                                )
                              }
                              list={`wizard-cron-presets-${row.id}`}
                              className="mt-1 w-full rounded-md px-2 py-1 font-mono"
                            />
                            <datalist id={`wizard-cron-presets-${row.id}`}>
                              {SCHEDULE_INTERVAL_PRESETS.map((preset) => (
                                <option key={preset.id} value={preset.cron}>
                                  {preset.label}
                                </option>
                              ))}
                            </datalist>
                          </label>
                          <label className="block">
                            <span className="font-medium text-slate-700">
                              {multiRow ? `Schedule ${rowNumber} timezone` : 'Timezone'}
                            </span>
                            <Select
                              value={row.timezone}
                              onChange={(e) =>
                                setScheduleRows((prev) =>
                                  prev.map((r) =>
                                    r.id === row.id ? { ...r, timezone: e.target.value } : r,
                                  ),
                                )
                              }
                              className="mt-1 w-full rounded-md px-2 py-1"
                            >
                              {timeZoneOptions.map((tz) => (
                                <option key={tz.value} value={tz.value}>
                                  {tz.label}
                                </option>
                              ))}
                            </Select>
                          </label>
                        </>
                      )}

                      {multiRow && (
                        <div className="flex justify-end">
                          <OutlinedButton
                            ref={getScheduleRemoveRef(rowIndex)}
                            size="sm"
                            aria-label={`Remove schedule ${rowNumber}`}
                            onClick={() => {
                              armScheduleRemovalFocus(rowIndex);
                              setScheduleRows((prev) => prev.filter((r) => r.id !== row.id));
                            }}
                          >
                            <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                            Remove
                          </OutlinedButton>
                        </div>
                      )}

                      {rowErr && (
                        <p
                          id={rowErrorId}
                          role="alert"
                          className="sm:col-span-4 text-[11px] text-rose-700"
                        >
                          {rowErr}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            <FormErrorSummary error={pipelineCreateError} />
          </form>
        )}
      </div>

      {/* Card Footer */}
      <div className="px-6 py-4 border-t border-slate-200 bg-slate-50/40 flex flex-wrap items-center justify-between gap-3">
        <div>
          {wizardState.activeStep > 1 && (
            <OutlinedButton
              size="sm"
              onClick={() =>
                commitState({
                  activeStep: (wizardState.activeStep - 1) as WizardStepNumber,
                })
              }
            >
              Back
            </OutlinedButton>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {wizardState.activeStep === 1 && (
            <ActionButton disabled={!step1Complete} onClick={() => commitState({ activeStep: 2 })}>
              Continue to Target Sink
            </ActionButton>
          )}

          {wizardState.activeStep === 2 && (
            <ActionButton disabled={!step2Complete} onClick={() => commitState({ activeStep: 3 })}>
              Continue to Tables &amp; Policy
            </ActionButton>
          )}

          {wizardState.activeStep === 3 && (
            <ActionButton
              disabled={!step3Complete}
              onClick={() =>
                commitState({
                  activeStep: isSelectedVersionApproved ? 5 : 4,
                })
              }
            >
              {isSelectedVersionApproved ? 'Continue to Schedule' : 'Continue to Approval Handoff'}
            </ActionButton>
          )}

          {wizardState.activeStep === 4 && (
            <>
              <OutlinedButton size="sm" onClick={handleSaveAndResumeLater}>
                Save &amp; Resume Later
              </OutlinedButton>
              <ActionButton
                disabled={!isSelectedVersionApproved}
                onClick={() => commitState({ activeStep: 5 })}
              >
                Continue to Schedule
              </ActionButton>
            </>
          )}

          {wizardState.activeStep === 5 && (
            <ActionButton
              type="submit"
              form="wizard-step-5-form"
              disabled={
                !canManagePipelines ||
                !isPolicyEndpointConsistent ||
                !isSelectedVersionApproved ||
                hasInvalidSchedule ||
                !namingValidation.isValid
              }
              disabledReason={
                !canManagePipelines
                  ? formatRbacRequirement('pipelines:manage', 'create pipelines')
                  : !isPolicyEndpointConsistent
                    ? 'Select an approved policy matching the chosen source and target sink on Step 3.'
                    : undefined
              }
              pending={createPipeline.isPending}
              pendingLabel="Creating…"
              icon={<Sparkles className="h-3.5 w-3.5" aria-hidden="true" />}
            >
              Create Pipeline
            </ActionButton>
          )}
        </div>
      </div>

      {secretDialogTarget !== null && (
        <DialogErrorBoundary
          title={secretDialogErrorTitle}
          chunkDescription="This dialog could not be loaded after a brief network interruption. Your wizard progress is still intact."
          description="Something went wrong while opening this dialog. Your wizard progress is still intact."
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
                title={secretDialogTitle}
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
              title={secretDialogTitle}
              returnFocusRef={secretTriggerRef}
              onClose={handleCloseSecretDialog}
              onCreated={(created) => {
                if (secretDialogTarget === 'source') {
                  setSourceForm((prev) => ({ ...prev, secretId: created.id }));
                  setSourceFieldErrors((prev) => {
                    if (!('secretId' in prev)) return prev;
                    const next = { ...prev };
                    delete next.secretId;
                    return next;
                  });
                } else if (secretDialogTarget === 'source-ssh') {
                  setSourceForm((prev) => ({ ...prev, sshTunnelSecretId: created.id }));
                  setSourceFieldErrors((prev) => {
                    if (!('sshTunnelSecretId' in prev)) return prev;
                    const next = { ...prev };
                    delete next.sshTunnelSecretId;
                    return next;
                  });
                } else if (secretDialogTarget === 'source-tls') {
                  setSourceForm((prev) => ({ ...prev, tlsClientSecretId: created.id }));
                  setSourceFieldErrors((prev) => {
                    if (!('tlsClientSecretId' in prev)) return prev;
                    const next = { ...prev };
                    delete next.tlsClientSecretId;
                    return next;
                  });
                } else if (secretDialogTarget === 'sink') {
                  setSinkForm((prev) => ({ ...prev, secretId: created.id }));
                  setSinkFieldErrors((prev) => {
                    if (!('secretId' in prev)) return prev;
                    const next = { ...prev };
                    delete next.secretId;
                    return next;
                  });
                } else if (secretDialogTarget === 'sink-ssh') {
                  setSinkForm((prev) => ({ ...prev, sshTunnelSecretId: created.id }));
                  setSinkFieldErrors((prev) => {
                    if (!('sshTunnelSecretId' in prev)) return prev;
                    const next = { ...prev };
                    delete next.sshTunnelSecretId;
                    return next;
                  });
                }
                CreateSecretDialog.resetIfFailed();
                setSecretDialogTarget(null);
              }}
            />
          </Suspense>
        </DialogErrorBoundary>
      )}
    </section>
  );
}
