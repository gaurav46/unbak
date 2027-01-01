import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type Query,
  type QueryClient,
  type QueryKey,
} from '@tanstack/react-query';
import { useRealtimeConnectionState } from '../context/RealtimeContext';
import { isActiveRunStatus } from '../lib/runMetrics';
import type { SourceTableRef } from '../lib/destinationNaming';
import {
  createPrivacySummaryQueryPredicate,
  hashPolicyPrivacySummaryRequest,
} from '../lib/privacySummary';
import { hashPolicySubsetEstimateRequest } from '../lib/subsetEstimate';
import { queryRetryDelay, shouldRetryQuery } from '../lib/queryRetry';
import { recordClassificationReviewEcho } from '../lib/realtime/classificationReviewEchoRegistry';
import { apiCall, apiDownload } from './client';
import {
  invalidatePolicyListsAndQueue,
  invalidateResourceDependencies,
} from './invalidationRegistry';
import type {
  AbortRunRequest,
  AddGroupMemberRequest,
  ApprovalDecisionRequest,
  ApprovalQueueEntry,
  BulkPipelineScheduleRequest,
  CatalogResponse,
  ClassificationLabel,
  ClassificationListResponse,
  ClassificationRecord,
  ClassificationSuggestion,
  ClonePipelineRequest,
  ImportPipelineRequest,
  ClonePolicyRequest,
  SyncPolicyWithParentRequest,
  CreateApiTokenRequest,
  CreateClassificationRulePackRequest,
  CreateConnectionRequest,
  CreateGroupRequest,
  CreateNotificationChannelRequest,
  CreateOAuthApplicationRequest,
  CreatePipelineRequest,
  CreatePipelineTagRequest,
  CreatePolicyRequest,
  CreateRoleRequest,
  CreateScimTokenRequest,
  CreateSecretRequest,
  CreateSinkRequest,
  CreateTransformPresetRequest,
  CreateUserInvitationRequest,
  CreateUserRequest,
  CreateWorkspaceRequest,
  SetWorkspaceGroupRolesRequest,
  SetWorkspaceMemberRolesRequest,
  UpdateWorkspaceRequest,
  UpdateScimGroupMappingRequest,
  ImportTransformPresetsRequest,
  Pipeline,
  PipelineHealthStatus,
  PipelineScheduleStatus,
  PolicyDefinition,
  PolicyExport,
  PolicyPreviewRequest,
  PolicyPreviewResponse,
  PipelineTimelineCategory,
  PolicyPrivacySummaryRequest,
  PolicySubsetEstimateRequest,
  PolicyVersionState,
  PreviewSchemaChangesForDraftResponse,
  PropagateTransformPresetRequest,
  ResetPasswordRequest,
  ApplySchemaChangesToDraftRequest,
  ResolveSchemaChangeRequest,
  RetryFailedPartitionsRequest,
  ReviewClassificationRequest,
  ReviewDecision,
  RotatePqcKeysRequest,
  RotateSecretRequest,
  Run,
  RunLogLevel,
  RunLogMode,
  RunLogsResponse,
  RunStatus,
  RuntimeEnvironmentSettingsResponse,
  SchemaChangeSeverity,
  SchemaChangeStatus,
  SourceSnapshot,
  ClearPipelineRequest,
  StartRunRequest,
  SuggestionStatus,
  TestConnectionRequest,
  TestNotificationChannelDraftRequest,
  TestSinkRequest,
  TestWorkspaceSmtpSettingsRequest,
  UnmaskSampleRequest,
  UpdateClassificationRulePackRequest,
  UpdateConnectionRequest,
  UpdateGroupRequest,
  UpdateNotificationChannelRequest,
  UpdatePipelineRequest,
  UpdatePipelineScheduleRequest,
  UpdatePipelineTagRequest,
  UpdatePolicyRequest,
  UpdateRoleRequest,
  UpdateRuntimeEnvironmentSettingRequest,
  UpdateSecretRequest,
  UpdateSinkRequest,
  UpdateTransformPresetRequest,
  UpdateUserRequest,
  UserGroupRecord,
  UpdateWorkspaceSignupSettingsRequest,
  UpdateWorkspaceSmtpSettingsRequest,
  ValidateExternalSecretRefRequest,
  RotateOAuthApplicationSecretRequest,
  UpdateOAuthApplicationRequest,
} from './types';

// ---------------------------------------------------------------------------------------------
// System status & worker fleet
// ---------------------------------------------------------------------------------------------

export { useSystemStatus, useSystemWorkers } from './shellHooks';

export function useSystemSettings(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: ['system', 'settings'],
    enabled: options?.enabled ?? true,
    queryFn: ({ signal }) => apiCall('get', '/system/settings', { signal }),
  });
}

export function useUpdateSystemSetting() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ key, body }: { key: string; body: UpdateRuntimeEnvironmentSettingRequest }) =>
      apiCall('put', '/system/settings/{key}', { path: { key }, body }),
    onSuccess: (updatedEntry) => {
      queryClient.setQueryData<RuntimeEnvironmentSettingsResponse | undefined>(
        ['system', 'settings'],
        (prev) =>
          prev
            ? {
                settings: prev.settings.map((entry) =>
                  entry.key === updatedEntry.key ? updatedEntry : entry,
                ),
              }
            : prev,
      );
      void queryClient.invalidateQueries({ queryKey: ['system', 'settings'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useResetSystemSetting() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (key: string) => apiCall('delete', '/system/settings/{key}', { path: { key } }),
    onSuccess: (updatedEntry) => {
      queryClient.setQueryData<RuntimeEnvironmentSettingsResponse | undefined>(
        ['system', 'settings'],
        (prev) =>
          prev
            ? {
                settings: prev.settings.map((entry) =>
                  entry.key === updatedEntry.key ? updatedEntry : entry,
                ),
              }
            : prev,
      );
      void queryClient.invalidateQueries({ queryKey: ['system', 'settings'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Connections, sinks and snapshots
// ---------------------------------------------------------------------------------------------

export const CONNECTIONS_HYDRATION_STALE_TIME_MS = 30_000;

function invalidateGovernanceReadiness(queryClient: QueryClient) {
  return queryClient.invalidateQueries({ queryKey: ['governance', 'readiness'], exact: true });
}

function invalidateRunsList(queryClient: QueryClient) {
  return queryClient.invalidateQueries({ queryKey: ['runs', 'list'] });
}

function invalidatePipelineRunCaches(
  queryClient: QueryClient,
  pipelineId: string | null | undefined,
  options?: { includeTimeline?: boolean },
): void {
  const scopedPipelineId = pipelineId?.trim() ? pipelineId : null;
  const syncSummaryKey = scopedPipelineId
    ? (['pipeline-sync-summary', scopedPipelineId] as const)
    : (['pipeline-sync-summary'] as const);
  void queryClient.invalidateQueries({ queryKey: syncSummaryKey });
  if (options?.includeTimeline ?? true) {
    const timelineKey = scopedPipelineId
      ? (['pipeline-timeline', scopedPipelineId] as const)
      : (['pipeline-timeline'] as const);
    void queryClient.invalidateQueries({ queryKey: timelineKey });
  }
}

export function useConnections(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: ['connections'],
    enabled: options?.enabled ?? true,
    staleTime: CONNECTIONS_HYDRATION_STALE_TIME_MS,
    queryFn: ({ signal }) => apiCall('get', '/connections', { signal }),
  });
}

export function useConnectionsOverview(options?: {
  enabled?: boolean;
  snapshotLimit?: number;
  discoveryJobLimit?: number;
}) {
  const queryClient = useQueryClient();
  const query =
    options?.snapshotLimit !== undefined || options?.discoveryJobLimit !== undefined
      ? {
          ...(options.snapshotLimit !== undefined ? { snapshot_limit: options.snapshotLimit } : {}),
          ...(options.discoveryJobLimit !== undefined
            ? { discovery_job_limit: options.discoveryJobLimit }
            : {}),
        }
      : undefined;
  const queryKey = query
    ? (['connections', 'overview', query] as const)
    : (['connections', 'overview'] as const);
  return useQuery({
    queryKey,
    enabled: options?.enabled ?? true,
    staleTime: CONNECTIONS_HYDRATION_STALE_TIME_MS,
    queryFn: async ({ signal }) => {
      const priorUpdateCounts = new Map<string, number>();
      for (const cached of queryClient.getQueryCache().findAll({ queryKey: ['connections'] })) {
        priorUpdateCounts.set(cached.queryHash, cached.state.dataUpdateCount);
      }

      const overview = await apiCall('get', '/connections/overview', {
        ...(query ? { query } : {}),
        signal,
      });

      const shouldSeedFromOverview = (targetKey: QueryKey): boolean => {
        const cached = queryClient.getQueryCache().find({ queryKey: targetKey, exact: true });
        if (!cached) {
          return true;
        }
        if (cached.state.fetchStatus === 'fetching') {
          return false;
        }
        const priorCount = priorUpdateCounts.get(cached.queryHash) ?? 0;
        return cached.state.dataUpdateCount === priorCount;
      };

      if (shouldSeedFromOverview(['connections'])) {
        queryClient.setQueryData(
          ['connections'],
          overview.map((entry) => entry.connection),
        );
      }
      for (const entry of overview) {
        const snapshotsKey = ['connections', entry.connection.id, 'snapshots'] as const;
        if (shouldSeedFromOverview(snapshotsKey)) {
          const existingSnapshots = queryClient.getQueryData<SourceSnapshot[]>(snapshotsKey);
          if (
            !existingSnapshots ||
            !entry.has_more_snapshots ||
            existingSnapshots.length <= entry.snapshots.length
          ) {
            queryClient.setQueryData(snapshotsKey, entry.snapshots);
          }
        }
        const discoveryJobsKey = ['connections', entry.connection.id, 'discovery-jobs'] as const;
        if (shouldSeedFromOverview(discoveryJobsKey)) {
          queryClient.setQueryData(discoveryJobsKey, entry.discovery_jobs);
        }
      }
      return overview;
    },
  });
}

export function useCreateConnection() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateConnectionRequest) => apiCall('post', '/connections', { body }),
    onSuccess: () => invalidateResourceDependencies(queryClient, 'connection_created'),
  });
}

export function useUpdateConnection() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: UpdateConnectionRequest }) =>
      apiCall('patch', '/connections/{id}', { path: { id }, body }),
    onSuccess: () => invalidateResourceDependencies(queryClient, 'connection_updated'),
  });
}

export function useDeleteConnection() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiCall('delete', '/connections/{id}', { path: { id } }),
    onSuccess: async (_data, deletedId) => {
      await invalidateResourceDependencies(queryClient, 'connection_deleted');
      queryClient.removeQueries({ queryKey: ['connections', deletedId] });
    },
  });
}

export function useTestConnection() {
  return useMutation({
    mutationFn: (body: TestConnectionRequest) => apiCall('post', '/connections/test', { body }),
  });
}

export function useTestConnectionById() {
  return useMutation({
    mutationFn: (id: string) => apiCall('post', '/connections/{id}/test', { path: { id } }),
  });
}

export function useSinks(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: ['sinks'],
    enabled: options?.enabled ?? true,
    queryFn: ({ signal }) => apiCall('get', '/sinks', { signal }),
  });
}

export function useCreateSink() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateSinkRequest) => apiCall('post', '/sinks', { body }),
    onSuccess: () => invalidateResourceDependencies(queryClient, 'sink_mutated'),
  });
}

export function useUpdateSink() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: UpdateSinkRequest }) =>
      apiCall('patch', '/sinks/{id}', { path: { id }, body }),
    onSuccess: () => invalidateResourceDependencies(queryClient, 'sink_mutated'),
  });
}

export function useDeleteSink() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiCall('delete', '/sinks/{id}', { path: { id } }),
    onSuccess: () => invalidateResourceDependencies(queryClient, 'sink_mutated'),
  });
}

export function useTestSink() {
  return useMutation({
    mutationFn: (body: TestSinkRequest) => apiCall('post', '/sinks/test', { body }),
  });
}

export function useTestSinkById() {
  return useMutation({
    mutationFn: (id: string) => apiCall('post', '/sinks/{id}/test', { path: { id } }),
  });
}

export function useSeedSampleDataset() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => apiCall('post', '/onboarding/sample-dataset'),
    onSuccess: () => invalidateResourceDependencies(queryClient, 'sample_dataset'),
  });
}

export function useDeleteSampleDataset() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (options?: { cascade?: boolean }) =>
      apiCall(
        'delete',
        '/onboarding/sample-dataset',
        options?.cascade ? { query: { cascade: true } } : undefined,
      ),
    onSuccess: async () => {
      await invalidateResourceDependencies(queryClient, 'sample_dataset');
      queryClient.removeQueries({ queryKey: ['snapshots'] });
    },
  });
}

export const DEFAULT_PROBE_POLL_INTERVAL_MS = 1000;
export const DEFAULT_PROBE_POLL_TIMEOUT_MS = 60_000;

let probePollIntervalMs = DEFAULT_PROBE_POLL_INTERVAL_MS;
let probePollTimeoutMs = DEFAULT_PROBE_POLL_TIMEOUT_MS;

/**
 * Tests shorten the probe poll interval instead of waiting on real time.
 * @testOnly
 */
export function setProbePollIntervalMs(ms: number): void {
  probePollIntervalMs = Math.max(0, ms);
}

/**
 * Tests shorten the probe wall-clock timeout instead of waiting on real time.
 * @testOnly
 */
export function setProbePollTimeoutMs(ms: number): void {
  probePollTimeoutMs = Math.max(0, ms);
}

/**
 * Poll a worker-dispatched probe job (`GET /api/probe-jobs/{job_id}`) while it is pending or
 * leased; stops polling on terminal states (`completed` / `failed`), on query errors after
 * bounded retries exhaust, or once the wall-clock timeout elapses.
 */
export function useProbeJob(jobId: string | null) {
  const queryClient = useQueryClient();
  const [pollEpoch, setPollEpoch] = useState(0);
  const [timedOutKey, setTimedOutKey] = useState<string | null>(null);
  const [isRechecking, setIsRechecking] = useState(false);
  const pollKey = jobId ? `${jobId}:${pollEpoch}` : null;
  const isTimedOutForKey = Boolean(pollKey) && timedOutKey === pollKey;
  const pollDeadlineRef = useRef<number | null>(null);

  const query = useQuery({
    queryKey: ['probe-jobs', jobId],
    enabled: Boolean(jobId),
    retry: shouldRetryQuery,
    retryDelay: queryRetryDelay,
    queryFn: ({ signal }) =>
      apiCall('get', '/probe-jobs/{job_id}', {
        path: { job_id: jobId ?? '' },
        signal,
      }),
    refetchInterval: (q) => {
      if (q.state.status === 'error' || q.state.fetchFailureCount > 0) return false;
      const status = q.state.data?.status;
      if (status === 'completed' || status === 'failed') return false;
      if (isTimedOutForKey) return false;
      if (pollDeadlineRef.current !== null && Date.now() >= pollDeadlineRef.current) {
        return false;
      }
      return import.meta.env.MODE === 'test' ? probePollIntervalMs : DEFAULT_PROBE_POLL_INTERVAL_MS;
    },
  });

  const isTerminal = query.data?.status === 'completed' || query.data?.status === 'failed';

  useEffect(() => {
    if (!pollKey || !jobId || isTerminal || query.isError || isTimedOutForKey) {
      pollDeadlineRef.current = null;
      return;
    }
    const timeoutMs =
      import.meta.env.MODE === 'test' ? probePollTimeoutMs : DEFAULT_PROBE_POLL_TIMEOUT_MS;
    pollDeadlineRef.current = Date.now() + timeoutMs;
    const timer = window.setTimeout(() => {
      setTimedOutKey(pollKey);
      void queryClient.cancelQueries({ queryKey: ['probe-jobs', jobId] });
    }, timeoutMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [pollKey, jobId, isTerminal, query.isError, isTimedOutForKey, queryClient]);

  const { refetch: queryRefetch } = query;
  const refetch = useCallback(async () => {
    setTimedOutKey(null);
    setPollEpoch((prev) => prev + 1);
    setIsRechecking(true);
    try {
      return await queryRefetch();
    } finally {
      setIsRechecking(false);
    }
  }, [queryRefetch]);

  const isTimedOut = isTimedOutForKey && !isTerminal && !query.isError;

  return {
    ...query,
    isTimedOut,
    isRechecking,
    refetch,
  };
}

/** Snapshots are listed per connection: the server has no global snapshot list. */
export function useSnapshots(connectionId: string | null, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: ['connections', connectionId, 'snapshots'],
    enabled: Boolean(connectionId) && (options?.enabled ?? true),
    staleTime: CONNECTIONS_HYDRATION_STALE_TIME_MS,
    queryFn: ({ signal }) =>
      apiCall('get', '/connections/{id}/snapshots', {
        path: { id: connectionId ?? '' },
        signal,
      }),
  });
}

/**
 * Discovery jobs for a source connection; pauses polling while the realtime WebSocket is connected
 * and polls every 1,500 ms as a fallback while any job is pending or leased during outages.
 */
export function useDiscoveryJobs(connectionId: string | null, options?: { enabled?: boolean }) {
  const connectionState = useRealtimeConnectionState();
  return useQuery({
    queryKey: ['connections', connectionId, 'discovery-jobs'],
    enabled: Boolean(connectionId) && (options?.enabled ?? true),
    staleTime: CONNECTIONS_HYDRATION_STALE_TIME_MS,
    queryFn: ({ signal }) =>
      apiCall('get', '/connections/{id}/discovery-jobs', {
        path: { id: connectionId ?? '' },
        signal,
      }),
    refetchInterval:
      connectionState === 'connected'
        ? false
        : (query) => {
            const jobs = query.state.data;
            const hasActive = jobs?.some((j) => j.status === 'pending' || j.status === 'leased');
            return hasActive ? 1500 : false;
          },
  });
}

/** Enqueue an asynchronous snapshot discovery job (`POST /connections/{id}/discover`, HTTP 202). */
export function useTriggerDiscovery(connectionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiCall('post', '/connections/{id}/discover', {
        path: { id: connectionId },
      }),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: ['connections', connectionId, 'discovery-jobs'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['connections', 'overview'],
        }),
      ]),
  });
}

/** Cancel an active (`pending` or `leased`) snapshot discovery job (`POST /connections/{id}/discovery-jobs/{job_id}/cancel`). */
export function useCancelDiscovery(connectionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (jobId: string) =>
      apiCall('post', '/connections/{id}/discovery-jobs/{job_id}/cancel', {
        path: { id: connectionId, job_id: jobId },
      }),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: ['connections', connectionId, 'discovery-jobs'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['connections', 'overview'],
        }),
      ]),
  });
}

/** The most recently discovered snapshot, used where the UI needs "the current" catalog. */
export function latestSnapshot(snapshots: readonly SourceSnapshot[] | undefined) {
  if (!snapshots || snapshots.length === 0) return undefined;
  return [...snapshots].sort((a, b) => b.discovered_at.localeCompare(a.discovered_at))[0];
}

export function useCatalog(snapshotId: string | null) {
  return useQuery({
    queryKey: ['snapshots', snapshotId, 'catalog'],
    enabled: Boolean(snapshotId),
    queryFn: ({ signal }) =>
      apiCall('get', '/snapshots/{id}/catalog', { path: { id: snapshotId ?? '' }, signal }),
  });
}

// ---------------------------------------------------------------------------------------------
// Schema drift ledger
// ---------------------------------------------------------------------------------------------

export interface SchemaChangesFilterParams {
  connection_id?: string | null;
  snapshot_id?: string | null;
  status?: SchemaChangeStatus;
  severity?: SchemaChangeSeverity;
  enabled?: boolean;
}

export function useSchemaChanges(params: SchemaChangesFilterParams = {}) {
  const { connection_id, snapshot_id, status, severity, enabled = true } = params;
  return useQuery({
    queryKey: [
      'schema-changes',
      {
        connection_id: connection_id ?? null,
        snapshot_id: snapshot_id ?? null,
        status: status ?? null,
        severity: severity ?? null,
      },
    ],
    enabled,
    queryFn: ({ signal }) =>
      apiCall('get', '/schema-changes', {
        query: {
          ...(connection_id ? { connection_id } : {}),
          ...(snapshot_id ? { snapshot_id } : {}),
          ...(status ? { status } : {}),
          ...(severity ? { severity } : {}),
        },
        signal,
      }),
  });
}

/** @testOnly */
export { useSchemaChangesSummary, type SchemaChangesSummaryParams } from './shellHooks';

export function useResolveSchemaChange() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: ResolveSchemaChangeRequest }) =>
      apiCall('post', '/schema-changes/{id}/resolve', {
        path: { id },
        body,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['schema-changes'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

/** Maximum number of in-flight resolve requests during bulk schema drift triage. */
export const SCHEMA_CHANGE_RESOLVE_CONCURRENCY_LIMIT = 4;

interface BulkResolveSchemaChangesVariables {
  ids: readonly string[];
  body: ResolveSchemaChangeRequest;
}

interface BulkResolveSchemaChangesFailure {
  id: string;
  error: unknown;
}

interface BulkResolveSchemaChangesResult {
  succeededIds: string[];
  failures: BulkResolveSchemaChangesFailure[];
}

/**
 * Resolve or acknowledge one or more schema changes with bounded concurrency.
 * Every outcome is collected by input index so succeeded IDs and failures stay
 * in deterministic input order, followed by a single post-batch query invalidation.
 */
export function useBulkResolveSchemaChanges() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      ids,
      body,
    }: BulkResolveSchemaChangesVariables): Promise<BulkResolveSchemaChangesResult> => {
      if (ids.length === 0) {
        return { succeededIds: [], failures: [] };
      }

      const succeededByIndex = new Map<number, string>();
      const failureByIndex = new Map<number, BulkResolveSchemaChangesFailure>();
      let nextIndex = 0;

      const workerCount = Math.min(SCHEMA_CHANGE_RESOLVE_CONCURRENCY_LIMIT, ids.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (nextIndex < ids.length) {
          const currentIndex = nextIndex;
          nextIndex += 1;
          const id = ids[currentIndex];
          if (!id) continue;
          try {
            await apiCall('post', '/schema-changes/{id}/resolve', {
              path: { id },
              body,
            });
            succeededByIndex.set(currentIndex, id);
          } catch (error) {
            failureByIndex.set(currentIndex, { id, error });
          }
        }
      });

      await Promise.all(workers);

      const succeededIds: string[] = [];
      const failures: BulkResolveSchemaChangesFailure[] = [];
      for (let i = 0; i < ids.length; i += 1) {
        const succeededId = succeededByIndex.get(i);
        if (succeededId !== undefined) succeededIds.push(succeededId);
        const failure = failureByIndex.get(i);
        if (failure) failures.push(failure);
      }

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['schema-changes'] }),
        queryClient.invalidateQueries({ queryKey: ['audit'] }),
      ]);

      return { succeededIds, failures };
    },
  });
}

export function usePreviewSchemaChangesForDraft(
  policyId: string | null,
  schemaChangeIds: readonly string[],
) {
  return useQuery({
    queryKey: ['schema-changes', 'preview-draft', policyId, schemaChangeIds] as const,
    enabled: Boolean(policyId) && schemaChangeIds.length > 0,
    queryFn: ({ signal }): Promise<PreviewSchemaChangesForDraftResponse> =>
      apiCall('post', '/schema-changes/preview-draft', {
        body: {
          policy_id: policyId!,
          schema_change_ids: [...schemaChangeIds],
        },
        signal,
      }),
  });
}

export function useApplySchemaChangesToDraft() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: ApplySchemaChangesToDraftRequest) =>
      apiCall('post', '/schema-changes/apply-to-draft', { body }),
    onSuccess: (data) => {
      void queryClient.invalidateQueries({ queryKey: ['policies'], exact: true });
      void queryClient.invalidateQueries({
        queryKey: ['policies', 'include-archived'],
        exact: true,
      });
      void queryClient.invalidateQueries({
        queryKey: ['policies', data.policy_id, 'versions-list'],
      });
      const draftVersion = data.draft_version?.version;
      if (typeof draftVersion === 'number') {
        void queryClient.invalidateQueries({
          queryKey: ['policies', data.policy_id, 'versions', draftVersion],
          exact: true,
        });
      }
      void queryClient.invalidateQueries({ queryKey: ['schema-changes'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Classification review
// ---------------------------------------------------------------------------------------------

export interface ClassificationListFilters {
  status?: SuggestionStatus;
  table_ref?: string;
  label?: ClassificationLabel;
  min_score?: number;
  search?: string;
  limit?: number;
}

export function useClassifications(
  snapshotId: string | null,
  filters: ClassificationListFilters = {},
) {
  const normalizedFilters: ClassificationListFilters = {
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.table_ref ? { table_ref: filters.table_ref } : {}),
    ...(filters.label ? { label: filters.label } : {}),
    ...(filters.min_score && filters.min_score > 0 ? { min_score: filters.min_score } : {}),
    ...(filters.search?.trim() ? { search: filters.search.trim() } : {}),
    ...(filters.limit !== undefined ? { limit: filters.limit } : {}),
  };
  return useInfiniteQuery({
    queryKey: ['snapshots', snapshotId, 'classifications', normalizedFilters] as const,
    enabled: Boolean(snapshotId),
    initialPageParam: 0,
    placeholderData: (
      previousData: InfiniteData<ClassificationListResponse, number> | undefined,
      previousQuery,
    ) => (previousQuery?.queryKey[1] === snapshotId ? keepPreviousData(previousData) : undefined),
    queryFn: ({ pageParam, signal }): Promise<ClassificationListResponse> =>
      apiCall('get', '/snapshots/{id}/classifications', {
        path: { id: snapshotId ?? '' },
        query: {
          ...normalizedFilters,
          offset: pageParam > 0 ? pageParam : undefined,
        },
        signal,
      }),
    getNextPageParam: (lastPage: ClassificationListResponse) =>
      lastPage.has_more ? lastPage.offset + lastPage.items.length : undefined,
  });
}

export interface ReviewVariables {
  suggestionId: string;
  body: ReviewClassificationRequest;
}

/** Maximum number of in-flight review requests during a bulk review. */
export const REVIEW_CONCURRENCY_LIMIT = 4;

interface ReviewedSuggestionEntry {
  suggestionId: string;
  decision: ReviewDecision;
  record: ClassificationRecord;
}

function decisionToSuggestionStatus(decision: ReviewDecision): SuggestionStatus {
  switch (decision) {
    case 'accept':
      return 'accepted';
    case 'reject':
      return 'rejected';
    case 'override':
      return 'overridden';
  }
}

function recommendedV1ActionForLabel(label: ClassificationLabel): string {
  switch (label) {
    case 'secret':
    case 'free_text_possible_phi':
      return 'drop';
    case 'phi.direct':
    case 'pii':
      return 'tokenize_or_fake';
    case 'phi.quasi':
      return 'generalize_or_date_shift';
    case 'confidential':
      return 'review';
    case 'public':
      return 'keep';
  }
}

function patchClassificationPage(
  page: ClassificationListResponse,
  updatesBySuggestionId: ReadonlyMap<string, ReviewedSuggestionEntry>,
  filters: ClassificationListFilters | undefined,
): { page: ClassificationListResponse; removedCount: number; changed: boolean } {
  let itemsChanged = false;
  let removedCount = 0;
  const nextItems: ClassificationSuggestion[] = [];

  for (const item of page.items) {
    const update = updatesBySuggestionId.get(item.id);
    if (!update) {
      nextItems.push(item);
      continue;
    }
    const nextStatus = decisionToSuggestionStatus(update.decision);
    const nextApproved =
      update.decision === 'reject' ? item.approved_classification : update.record;
    const effectiveLabel = nextApproved?.label ?? item.suggested_label;
    const updatedItem: ClassificationSuggestion = {
      ...item,
      status: nextStatus,
      approved_classification: nextApproved,
      recommended_action: recommendedV1ActionForLabel(effectiveLabel),
    };
    itemsChanged = true;

    const dropsByStatus = Boolean(filters?.status && filters.status !== nextStatus);
    const dropsByLabel = Boolean(filters?.label && filters.label !== effectiveLabel);
    if (dropsByStatus || dropsByLabel) {
      removedCount += 1;
    } else {
      nextItems.push(updatedItem);
    }
  }

  const hasReviewedChanged = !page.has_reviewed;
  if (!itemsChanged && !hasReviewedChanged) {
    return { page, removedCount: 0, changed: false };
  }

  return {
    page: {
      ...page,
      items: itemsChanged ? nextItems : page.items,
      has_reviewed: true,
    },
    removedCount,
    changed: true,
  };
}

function patchCachedClassifications(
  queryClient: QueryClient,
  snapshotId: string,
  reviewedEntries: readonly ReviewedSuggestionEntry[],
): void {
  const updatesBySuggestionId = new Map<string, ReviewedSuggestionEntry>();
  for (const entry of reviewedEntries) {
    updatesBySuggestionId.set(entry.suggestionId, entry);
  }
  if (updatesBySuggestionId.size === 0) return;

  const cachedQueries = queryClient.getQueriesData<
    InfiniteData<ClassificationListResponse, number> | ClassificationListResponse
  >({
    queryKey: ['snapshots', snapshotId, 'classifications'],
  });

  for (const [queryKey, data] of cachedQueries) {
    if (!data) continue;
    const rawFilters: unknown = Array.isArray(queryKey) ? queryKey[3] : undefined;
    const filters =
      rawFilters && typeof rawFilters === 'object'
        ? (rawFilters as ClassificationListFilters)
        : undefined;

    if ('pages' in data && Array.isArray(data.pages)) {
      let totalRemoved = 0;
      let anyChanged = false;
      const patchedPages = data.pages.map((page) => {
        const res = patchClassificationPage(page, updatesBySuggestionId, filters);
        totalRemoved += res.removedCount;
        if (res.changed) anyChanged = true;
        return res.page;
      });
      if (!anyChanged) continue;
      const finalPages =
        totalRemoved > 0
          ? patchedPages.map((page) => {
              const nextTotal = Math.max(0, page.total - totalRemoved);
              return {
                ...page,
                total: nextTotal,
                has_more: page.offset + page.items.length < nextTotal,
              };
            })
          : patchedPages;
      queryClient.setQueryData<InfiniteData<ClassificationListResponse, number>>(queryKey, {
        ...data,
        pages: finalPages,
      });
    } else if ('items' in data && Array.isArray(data.items)) {
      const res = patchClassificationPage(data, updatesBySuggestionId, filters);
      if (!res.changed) continue;
      const nextTotal = Math.max(0, res.page.total - res.removedCount);
      queryClient.setQueryData<ClassificationListResponse>(queryKey, {
        ...res.page,
        total: nextTotal,
        has_more: res.page.offset + res.page.items.length < nextTotal,
      });
    }
  }
}

function patchCachedCatalogLabels(
  queryClient: QueryClient,
  snapshotId: string,
  reviewedEntries: readonly ReviewedSuggestionEntry[],
): void {
  const labelByColumnId = new Map<string, ClassificationLabel>();
  for (const { decision, record } of reviewedEntries) {
    if (decision === 'accept' || decision === 'override') {
      labelByColumnId.set(record.column_id, record.label);
    }
  }
  if (labelByColumnId.size === 0) return;

  queryClient.setQueryData<CatalogResponse>(['snapshots', snapshotId, 'catalog'], (prev) => {
    if (!prev) return prev;
    let catalogChanged = false;
    const nextTables = prev.tables.map((table) => {
      let tableChanged = false;
      const nextColumns = table.columns.map((column) => {
        const nextLabel = labelByColumnId.get(column.id);
        if (nextLabel === undefined || column.classification_label === nextLabel) {
          return column;
        }
        tableChanged = true;
        return { ...column, classification_label: nextLabel };
      });
      if (!tableChanged) return table;
      catalogChanged = true;
      return { ...table, columns: nextColumns };
    });
    return catalogChanged ? { ...prev, tables: nextTables } : prev;
  });
}

/**
 * Review one or more suggestions. The server reviews one suggestion per request, so a bulk
 * review runs with bounded concurrency; every outcome is reported in input order so partial
 * failures remain visible and retryable.
 */
export function useReviewClassifications(snapshotId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (reviews: readonly ReviewVariables[]) => {
      const reviewedByIndex = new Map<number, ReviewedSuggestionEntry>();
      const failureByIndex = new Map<number, { suggestionId: string; error: unknown }>();
      let nextIndex = 0;

      const workerCount = Math.min(REVIEW_CONCURRENCY_LIMIT, reviews.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (nextIndex < reviews.length) {
          const currentIndex = nextIndex;
          nextIndex += 1;
          const review = reviews[currentIndex];
          if (!review) continue;
          try {
            const record = await apiCall('post', '/classifications/{id}/review', {
              path: { id: review.suggestionId },
              body: review.body,
            });
            recordClassificationReviewEcho(record.id);
            reviewedByIndex.set(currentIndex, {
              suggestionId: review.suggestionId,
              decision: review.body.decision,
              record,
            });
          } catch (error) {
            failureByIndex.set(currentIndex, { suggestionId: review.suggestionId, error });
          }
        }
      });

      await Promise.all(workers);

      const reviewedEntries: ReviewedSuggestionEntry[] = [];
      const failures: { suggestionId: string; error: unknown }[] = [];
      for (let i = 0; i < reviews.length; i += 1) {
        const reviewedEntry = reviewedByIndex.get(i);
        if (reviewedEntry) reviewedEntries.push(reviewedEntry);
        const failure = failureByIndex.get(i);
        if (failure) failures.push(failure);
      }

      if (snapshotId && reviewedEntries.length > 0) {
        patchCachedClassifications(queryClient, snapshotId, reviewedEntries);
        patchCachedCatalogLabels(queryClient, snapshotId, reviewedEntries);
      }

      return {
        reviewed: reviewedEntries.length,
        records: reviewedEntries.map((entry) => entry.record),
        failures,
      };
    },
    onSettled: (data) => {
      if (!data || data.reviewed <= 0) {
        return;
      }
      void queryClient.invalidateQueries({
        queryKey: ['policies'],
        predicate: createPrivacySummaryQueryPredicate(snapshotId),
      });
    },
  });
}

/** Audited unmask (Approver only, enforced by the server). The sample id is the suggestion id. */
export function useUnmaskSample() {
  return useMutation({
    mutationFn: ({ suggestionId, body }: { suggestionId: string; body: UnmaskSampleRequest }) =>
      apiCall('post', '/samples/{id}/unmask', { path: { id: suggestionId }, body }),
  });
}

// ---------------------------------------------------------------------------------------------
// Classification rule packs
// ---------------------------------------------------------------------------------------------

export function useClassificationRulePacks(enabled = true) {
  return useQuery({
    queryKey: ['classification-rules'],
    enabled,
    queryFn: ({ signal }) => apiCall('get', '/classification-rules', { signal }),
  });
}

export function useCreateClassificationRulePack() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateClassificationRulePackRequest) =>
      apiCall('post', '/classification-rules', { body }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['classification-rules'] }),
  });
}

export function useUpdateClassificationRulePack() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: UpdateClassificationRulePackRequest }) =>
      apiCall('patch', '/classification-rules/{id}', { path: { id }, body }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['classification-rules'] }),
  });
}

export function useDeleteClassificationRulePack() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiCall('delete', '/classification-rules/{id}', { path: { id } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['classification-rules'] }),
  });
}

// ---------------------------------------------------------------------------------------------
// Transform presets
// ---------------------------------------------------------------------------------------------

export function useTransformPresets(enabled = true) {
  return useQuery({
    queryKey: ['transform-presets'],
    enabled,
    queryFn: ({ signal }) => apiCall('get', '/transform-presets', { signal }),
  });
}

interface TransformPresetUsageQueryOptions {
  includeOccurrences?: boolean;
  presetId?: string;
  enabled?: boolean;
}

export function useTransformPresetUsage(options?: TransformPresetUsageQueryOptions) {
  const includeOccurrences = options?.includeOccurrences;
  const presetId = options?.presetId;
  const enabled = options?.enabled ?? true;
  const query =
    includeOccurrences !== undefined || presetId !== undefined
      ? {
          ...(includeOccurrences !== undefined ? { include_occurrences: includeOccurrences } : {}),
          ...(presetId !== undefined ? { preset_id: presetId } : {}),
        }
      : undefined;

  return useQuery({
    queryKey: [
      'transform-presets',
      'usage',
      { include_occurrences: includeOccurrences ?? true, preset_id: presetId ?? null },
    ],
    enabled,
    queryFn: ({ signal }) => apiCall('get', '/transform-presets/usage', { query, signal }),
  });
}

export function useCreateTransformPreset() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateTransformPresetRequest) =>
      apiCall('post', '/transform-presets', { body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['transform-presets'] });
    },
  });
}

export function useUpdateTransformPreset() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: UpdateTransformPresetRequest }) =>
      apiCall('patch', '/transform-presets/{id}', { path: { id }, body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['transform-presets'] });
    },
  });
}

export function useDeleteTransformPreset() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiCall('delete', '/transform-presets/{id}', { path: { id } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['transform-presets'] });
    },
  });
}

export function usePropagateTransformPreset() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: PropagateTransformPresetRequest }) =>
      apiCall('post', '/transform-presets/{id}/propagate', { path: { id }, body }),
    onSuccess: (data) => {
      void queryClient.invalidateQueries({ queryKey: ['transform-presets'] });
      const modifiedPolicies = data.policies.filter(
        (item) => item.outcome === 'created_draft' || item.outcome === 'updated_draft',
      );
      if (modifiedPolicies.length === 0) {
        return;
      }
      void invalidatePolicyListsAndQueue(queryClient);
      for (const item of modifiedPolicies) {
        void queryClient.invalidateQueries({
          queryKey: ['policies', item.policy_id, 'versions-list'],
        });
        if (typeof item.version === 'number') {
          void queryClient.invalidateQueries({
            queryKey: ['policies', item.policy_id, 'versions', item.version],
            exact: true,
          });
        }
      }
    },
  });
}

export function useExportTransformPresets() {
  return useMutation({
    mutationFn: () => apiCall('get', '/transform-presets/export', {}),
  });
}

export function useImportTransformPresets() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: ImportTransformPresetsRequest) =>
      apiCall('post', '/transform-presets/import', { body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['transform-presets'] });
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Policies and approvals
// ---------------------------------------------------------------------------------------------

export function usePolicies(enabled = true, options?: { includeArchived?: boolean }) {
  const includeArchived = Boolean(options?.includeArchived);
  return useQuery({
    queryKey: includeArchived ? ['policies', 'include-archived'] : ['policies'],
    enabled,
    queryFn: ({ signal }) =>
      apiCall('get', '/policies', {
        query: includeArchived ? { include_archived: true } : undefined,
        signal,
      }),
  });
}

export function useCreatePolicy() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreatePolicyRequest) => apiCall('post', '/policies', { body }),
    onSuccess: () => invalidateResourceDependencies(queryClient, 'policy_mutated'),
  });
}

const IMMUTABLE_POLICY_VERSION_STATES: ReadonlySet<PolicyVersionState> = new Set([
  'rejected',
  'retired',
]);

export function useUpdatePolicy(policyId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdatePolicyRequest) =>
      apiCall('patch', '/policies/{id}', { path: { id: policyId }, body }),
    onSuccess: () => invalidateResourceDependencies(queryClient, 'policy_mutated'),
  });
}

export function useClonePolicy() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ sourcePolicyId, body }: { sourcePolicyId: string; body: ClonePolicyRequest }) =>
      apiCall('post', '/policies/{id}/clone', { path: { id: sourcePolicyId }, body }),
    onSuccess: () => invalidateResourceDependencies(queryClient, 'policy_mutated'),
  });
}

export function useArchivePolicy() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (policyId: string) =>
      apiCall('post', '/policies/{id}/archive', { path: { id: policyId } }),
    onSuccess: () => invalidateResourceDependencies(queryClient, 'policy_mutated'),
  });
}

export function useRestorePolicy() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (policyId: string) =>
      apiCall('post', '/policies/{id}/restore', { path: { id: policyId } }),
    onSuccess: () => invalidateResourceDependencies(queryClient, 'policy_mutated'),
  });
}

export function usePolicyInheritance(policyId: string | null, enabled = true) {
  return useQuery({
    queryKey: ['policy-inheritance', policyId] as const,
    enabled: Boolean(policyId) && enabled,
    queryFn: ({ signal }) =>
      apiCall('get', '/policies/{id}/inheritance', {
        path: { id: policyId ?? '' },
        signal,
      }),
  });
}

export function useSyncPolicyWithParent() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      policyId,
      body = {},
    }: {
      policyId: string;
      body?: SyncPolicyWithParentRequest;
    }) => apiCall('post', '/policies/{id}/sync-parent', { path: { id: policyId }, body }),
    onSuccess: (resp) => {
      void queryClient.invalidateQueries({ queryKey: ['policies', resp.policy.id] });
      void queryClient.invalidateQueries({ queryKey: ['policy-inheritance', resp.policy.id] });
      return invalidateResourceDependencies(queryClient, 'policy_mutated');
    },
  });
}

export function useDetachPolicy() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (policyId: string) =>
      apiCall('post', '/policies/{id}/detach', { path: { id: policyId } }),
    onSuccess: (policy) => {
      void queryClient.invalidateQueries({ queryKey: ['policies', policy.id] });
      void queryClient.invalidateQueries({ queryKey: ['policy-inheritance', policy.id] });
      return invalidateResourceDependencies(queryClient, 'policy_mutated');
    },
  });
}

function policyExportQuery(policyId: string, version: number) {
  return {
    queryKey: ['policies', policyId, 'versions', version] as const,
    staleTime: (query: Query<PolicyExport>) => {
      const state = query.state.data?.version.state;
      if (state && IMMUTABLE_POLICY_VERSION_STATES.has(state)) {
        return Infinity;
      }
      return CONNECTIONS_HYDRATION_STALE_TIME_MS;
    },
    // `version` must always be explicit: without it the server returns the latest *approved*
    // version, not the latest one.
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      apiCall('get', '/policies/{id}/export', {
        path: { id: policyId },
        query: { version },
        signal,
      }),
  };
}

/**
 * List metadata-only version summaries (`include_definition=false`) of a policy sorted
 * descending, optionally filtered by state.
 */
export function usePolicyVersionSummaries(policyId: string | null, state?: PolicyVersionState) {
  return useQuery({
    queryKey: ['policies', policyId, 'versions-list', state ?? 'all', 'summary'],
    enabled: Boolean(policyId),
    queryFn: ({ signal }) =>
      apiCall('get', '/policies/{id}/versions', {
        path: { id: policyId ?? '' },
        query: state ? { state, include_definition: false } : { include_definition: false },
        signal,
      }),
  });
}

/** A policy version with its policy and recorded approvals (`GET /policies/{id}/export`). */
export function usePolicyVersion(policyId: string | null, version: number | null) {
  return useQuery({
    ...policyExportQuery(policyId ?? '', version ?? 0),
    enabled: Boolean(policyId) && version !== null && version > 0,
  });
}

const EMPTY_POLICY_TABLES_MAP: ReadonlyMap<string, readonly SourceTableRef[]> = new Map();

/**
 * Fetch and cache compact source table-name projections for all unique `(policy_id, policy_version)`
 * pairs used by sibling pipelines on `sinkId` via a single `GET /sinks/{id}/policy-tables` query.
 *
 * Excluded pipelines (`options.excludePipelineId`) are filtered in memory so create, edit, and
 * clone forms share one cached sink query, and `policyTablesByKey` / `refetchFailed` remain
 * referentially stable across unrelated parent renders.
 */
export function useSiblingPolicyTables(
  sinkId: string | null | undefined,
  pipelines: readonly Pipeline[],
  options?: { excludePipelineId?: string },
) {
  const queryClient = useQueryClient();
  const excludePipelineId = options?.excludePipelineId;
  const siblingPolicyKeysSignature = useMemo(() => {
    if (!sinkId) return '';
    const keys = new Set<string>();
    for (const pipe of pipelines) {
      if (pipe.sink_id !== sinkId) continue;
      if (excludePipelineId && pipe.id === excludePipelineId) continue;
      if (!pipe.policy_id || pipe.policy_version <= 0) continue;
      keys.add(`${pipe.policy_id}:${pipe.policy_version}`);
    }
    if (keys.size === 0) return '';
    return Array.from(keys).sort().join(',');
  }, [sinkId, pipelines, excludePipelineId]);

  const enabled = Boolean(sinkId) && siblingPolicyKeysSignature.length > 0;

  const query = useQuery({
    queryKey: ['sinks', sinkId ?? null, 'policy-tables'] as const,
    enabled,
    staleTime: CONNECTIONS_HYDRATION_STALE_TIME_MS,
    queryFn: ({ signal }) =>
      apiCall('get', '/sinks/{id}/policy-tables', {
        path: { id: sinkId ?? '' },
        signal,
      }),
  });

  const policyTablesByKey = useMemo(() => {
    if (!siblingPolicyKeysSignature || !query.data) {
      return EMPTY_POLICY_TABLES_MAP;
    }
    const allowedKeys = new Set(siblingPolicyKeysSignature.split(','));
    const map = new Map<string, readonly SourceTableRef[]>();
    for (const entry of query.data) {
      const key = `${entry.policy_id}:${entry.policy_version}`;
      if (!allowedKeys.has(key)) continue;
      map.set(key, entry.tables);
    }
    return map;
  }, [query.data, siblingPolicyKeysSignature]);

  const refetchFailed = useCallback(async () => {
    if (!sinkId || !enabled) return;
    await queryClient.refetchQueries({
      queryKey: ['sinks', sinkId, 'policy-tables'],
      exact: true,
    });
  }, [queryClient, sinkId, enabled]);

  return {
    policyTablesByKey,
    isLoading: enabled && query.isLoading,
    isFetching: enabled && query.isFetching,
    hasError: enabled && query.isError,
    error: enabled && query.isError ? query.error : null,
    refetchFailed,
  };
}

export function useCreatePolicyVersion(policyId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (definition: PolicyDefinition) =>
      apiCall('post', '/policies/{id}/versions', { path: { id: policyId }, body: { definition } }),
    onSuccess: (created) =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ['policies'], exact: true }),
        queryClient.invalidateQueries({ queryKey: ['policies', 'include-archived'], exact: true }),
        queryClient.invalidateQueries({ queryKey: ['policies', policyId, 'versions-list'] }),
        queryClient.invalidateQueries({
          queryKey: ['policies', policyId, 'versions', created.version],
          exact: true,
        }),
        queryClient.invalidateQueries({ queryKey: ['approvals', 'queue'] }),
      ]),
  });
}

export function useSubmitPolicyVersion(policyId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (version: number) =>
      apiCall('post', '/policies/{id}/versions/{v}/submit', {
        path: { id: policyId, v: version },
      }),
    onSuccess: (_data, version) =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ['policies'], exact: true }),
        queryClient.invalidateQueries({ queryKey: ['policies', 'include-archived'], exact: true }),
        queryClient.invalidateQueries({ queryKey: ['policies', policyId, 'versions-list'] }),
        queryClient.invalidateQueries({
          queryKey: ['policies', policyId, 'versions', version],
          exact: true,
        }),
        queryClient.invalidateQueries({ queryKey: ['approvals', 'queue'] }),
      ]),
  });
}

/**
 * Statelessly preview column de-identification transforms and `PolicyCompiler` warnings on
 * cached masked (or audited unmasked) samples without mutating saved policy versions.
 */
export function previewPolicyColumns(
  policyId: string,
  body: PolicyPreviewRequest,
  signal?: AbortSignal,
): Promise<PolicyPreviewResponse> {
  return apiCall('post', '/policies/{id}/preview', {
    path: { id: policyId },
    body,
    signal,
  });
}

/**
 * Bounded cache retention for draft/version privacy summary entries so rapid editing
 * does not accumulate stale entries across TanStack Query's 5-minute default `gcTime`.
 */
export const PRIVACY_SUMMARY_GC_TIME_MS = 30_000;

/**
 * Bounded cache retention for filtered search queries so typed search terms
 * do not accumulate across TanStack Query's 5-minute default `gcTime`.
 */
export const SEARCH_QUERY_GC_TIME_MS = 30_000;

/**
 * Compute server-authoritative Privacy Hub protection coverage counts, per-table risk counts,
 * and grouped recommended column rules for a saved policy version or unsaved draft definition.
 */
export function usePolicyPrivacySummary(
  policyId: string | null,
  body: PolicyPrivacySummaryRequest,
  options?: { enabled?: boolean },
) {
  const requestHash = useMemo(() => hashPolicyPrivacySummaryRequest(body), [body]);
  return useQuery({
    queryKey: ['policies', policyId, 'privacy-summary', requestHash],
    enabled: Boolean(policyId) && (options?.enabled ?? true),
    gcTime: PRIVACY_SUMMARY_GC_TIME_MS,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      apiCall('post', '/policies/{id}/privacy-summary', {
        path: { id: policyId! },
        body,
        signal,
      }),
  });
}

/**
 * Compute server-authoritative subset row and byte volume estimates for a saved policy version
 * or unsaved draft subsetting configuration (`POST /api/policies/{id}/subset-estimate`).
 */
export function usePolicySubsetEstimate(
  policyId: string | null,
  body: PolicySubsetEstimateRequest,
  options?: { enabled?: boolean },
) {
  const requestHash = useMemo(() => hashPolicySubsetEstimateRequest(body), [body]);
  return useQuery({
    queryKey: ['policies', policyId, 'subset-estimate', requestHash],
    enabled: Boolean(policyId) && (options?.enabled ?? true),
    gcTime: PRIVACY_SUMMARY_GC_TIME_MS,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      apiCall('post', '/policies/{id}/subset-estimate', {
        path: { id: policyId! },
        body,
        signal,
      }),
  });
}

export type { ApprovalQueueEntry };

export interface UseApprovalQueueOptions {
  showAll?: boolean;
  includePolicyIds?: ReadonlySet<string>;
  versionId?: string | null;
  includeDefinitions?: boolean;
  limit?: number;
  offset?: number;
  enabled?: boolean;
}

/**
 * Server-aggregated policy versions for the approvals screen (`GET /api/approvals/queue`).
 * Defaults to `include_definitions=false` so large queues transfer compact metadata summaries
 * while active cards lazily fetch full exports via `usePolicyVersion`. When full definitions are
 * present in the response, hydrates individual `['policies', id, 'versions', v]` cache entries so
 * navigating to `PolicyEditorScreen` reuses warm exports without refetching.
 */
export function useApprovalQueue(options: UseApprovalQueueOptions = {}) {
  const {
    showAll = false,
    includePolicyIds,
    versionId = null,
    includeDefinitions = false,
    limit,
    offset,
    enabled = true,
  } = options;
  const queryClient = useQueryClient();
  const sortedIncludeIds = includePolicyIds ? Array.from(includePolicyIds).sort() : [];

  const query = useQuery({
    queryKey: [
      'approvals',
      'queue',
      {
        showAll,
        includePolicyIds: sortedIncludeIds,
        versionId,
        includeDefinitions,
        limit: limit ?? null,
        offset: offset ?? null,
      },
    ] as const,
    enabled,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => {
      const entries = await apiCall('get', '/approvals/queue', {
        query: {
          show_all: showAll ? true : undefined,
          include_policy_id: sortedIncludeIds.length > 0 ? sortedIncludeIds : undefined,
          version_id: versionId ?? undefined,
          include_definitions: includeDefinitions ? undefined : false,
          limit,
          offset,
        },
        signal,
      });
      for (const entry of entries) {
        if (entry.current.version.definition != null) {
          const fullCurrent: PolicyExport = {
            export_version: entry.current.export_version,
            policy: entry.current.policy ?? entry.policy,
            version: {
              ...entry.current.version,
              definition: entry.current.version.definition,
            },
            approvals: entry.current.approvals,
          };
          queryClient.setQueryData(
            ['policies', entry.policy.id, 'versions', entry.current.version.version],
            fullCurrent,
          );
        }
        if (entry.previous && entry.previous.version.definition != null) {
          const fullPrevious: PolicyExport = {
            export_version: entry.previous.export_version,
            policy: entry.previous.policy ?? entry.policy,
            version: {
              ...entry.previous.version,
              definition: entry.previous.version.definition,
            },
            approvals: entry.previous.approvals,
          };
          queryClient.setQueryData(
            ['policies', entry.policy.id, 'versions', entry.previous.version.version],
            fullPrevious,
          );
        }
      }
      return entries;
    },
  });

  return {
    entries: query.data ?? [],
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    error: query.error,
    refetch: async () => {
      await query.refetch();
    },
  };
}

export function usePolicyDecision() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      policyId,
      version,
      decision,
      body,
    }: {
      policyId: string;
      version: number;
      decision: 'approve' | 'reject';
      body: ApprovalDecisionRequest;
    }) => {
      const path = { id: policyId, v: version };
      return decision === 'approve'
        ? apiCall('post', '/policies/{id}/versions/{v}/approve', { path, body })
        : apiCall('post', '/policies/{id}/versions/{v}/reject', { path, body });
    },
    onSuccess: (data, variables) => {
      // Do not return the refetch promise: per-call `onSuccess` must record the decided version
      // before the invalidated queue refetches and filters out non-review cards.
      void queryClient.invalidateQueries({ queryKey: ['policies'], exact: true });
      void queryClient.invalidateQueries({
        queryKey: ['policies', 'include-archived'],
        exact: true,
      });
      // Patch any already-cached PolicyExport in place (definition is immutable across decisions)
      // and mark affected version exports stale with `refetchType: 'none'` so active ApprovalCard
      // observers do not trigger redundant `GET /policies/{id}/export` refetches on decide.
      queryClient.setQueryData<PolicyExport>(
        ['policies', variables.policyId, 'versions', variables.version],
        (existing) => {
          if (!existing || !data?.policy_version || !data?.approval) return existing;
          const hasApproval = existing.approvals.some((a) => a.id === data.approval.id);
          return {
            ...existing,
            policy:
              variables.decision === 'approve'
                ? {
                    ...existing.policy,
                    latest_approved_version: variables.version,
                    latest_version_state:
                      existing.policy.latest_version === variables.version
                        ? data.policy_version.state
                        : existing.policy.latest_version_state,
                  }
                : {
                    ...existing.policy,
                    latest_version_state:
                      existing.policy.latest_version === variables.version
                        ? data.policy_version.state
                        : existing.policy.latest_version_state,
                  },
            version: data.policy_version,
            approvals: hasApproval ? existing.approvals : [...existing.approvals, data.approval],
          };
        },
      );
      // Keep `refetchType: 'none'` for the decided version (already patched in place above when the
      // decision response includes both `policy_version` and `approval`).
      void queryClient.invalidateQueries({
        queryKey: ['policies', variables.policyId, 'versions', variables.version],
        exact: true,
        refetchType: 'none',
      });
      if (variables.decision === 'approve') {
        // Approved predecessors are retired server-side by this approval and are not included in
        // the mutation response, so active observers must refetch to observe `retired`.
        void queryClient.invalidateQueries({
          queryKey: ['policies', variables.policyId, 'versions'],
          predicate: (query) => {
            if (query.queryKey.length === 4 && query.queryKey[3] === variables.version) {
              return false;
            }
            const cached = query.state.data as PolicyExport | undefined;
            return cached?.version?.state === 'approved';
          },
        });
      }
      void queryClient.invalidateQueries({
        queryKey: ['policies', variables.policyId, 'versions-list'],
      });
      // Mark all cached approval queue views stale, and only actively refetch views that already
      // retain the decided policy (`showAll` or `includePolicyIds`). Otherwise `ApprovalsScreen`
      // switches to a new key including the decided policy on the next render, avoiding a racing
      // refetch of the old key that would temporarily drop and unmount the card.
      void queryClient.invalidateQueries({
        queryKey: ['approvals', 'queue'],
        refetchType: 'none',
      });
      void queryClient.invalidateQueries({
        queryKey: ['approvals', 'queue'],
        predicate: (query) => {
          const params = query.queryKey[2] as
            { showAll?: boolean; includePolicyIds?: readonly string[] } | undefined;
          return Boolean(params?.showAll || params?.includePolicyIds?.includes(variables.policyId));
        },
      });
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Pipelines and runs
// ---------------------------------------------------------------------------------------------

export interface PipelineListFilters {
  q?: string;
  schedule_status?: PipelineScheduleStatus;
  tag_ids?: readonly string[];
  health_status?: PipelineHealthStatus;
  connection_id?: string;
  sink_id?: string;
}

export interface UsePipelinesOptions extends PipelineListFilters {
  enabled?: boolean;
}

function normalizePipelineFilters(options: PipelineListFilters) {
  const q = options.q?.trim() || undefined;
  const schedule_status = options.schedule_status || undefined;
  const normalizedTagIds = Array.from(
    new Set((options.tag_ids ?? []).map((id) => id.trim()).filter(Boolean)),
  ).sort();
  const tag_ids = normalizedTagIds.length > 0 ? normalizedTagIds.join(',') : undefined;
  const health_status = options.health_status || undefined;
  const connection_id = options.connection_id?.trim() || undefined;
  const sink_id = options.sink_id?.trim() || undefined;
  const hasFilters = Boolean(
    q || schedule_status || tag_ids || health_status || connection_id || sink_id,
  );
  return {
    q,
    schedule_status,
    tag_ids,
    health_status,
    connection_id,
    sink_id,
    hasFilters,
  };
}

export function usePipelines(enabledOrOptions: boolean | UsePipelinesOptions = true) {
  const options: UsePipelinesOptions =
    typeof enabledOrOptions === 'boolean' ? { enabled: enabledOrOptions } : enabledOrOptions;
  const enabled = options.enabled ?? true;
  const { q, schedule_status, tag_ids, health_status, connection_id, sink_id, hasFilters } =
    normalizePipelineFilters(options);
  return useQuery({
    queryKey: hasFilters
      ? [
          'pipelines',
          'list',
          { q, schedule_status, tag_ids, health_status, connection_id, sink_id },
        ]
      : ['pipelines'],
    enabled,
    placeholderData: hasFilters ? keepPreviousData : undefined,
    ...(hasFilters ? { gcTime: SEARCH_QUERY_GC_TIME_MS } : {}),
    queryFn: ({ signal }) =>
      apiCall('get', '/pipelines', {
        query: hasFilters
          ? { q, schedule_status, tag_ids, health_status, connection_id, sink_id }
          : undefined,
        signal,
      }),
  });
}

export function useWorkspacePipelineHealthSummary(
  enabledOrOptions: boolean | UsePipelinesOptions = true,
) {
  const connectionState = useRealtimeConnectionState();
  const options: UsePipelinesOptions =
    typeof enabledOrOptions === 'boolean' ? { enabled: enabledOrOptions } : enabledOrOptions;
  const enabled = options.enabled ?? true;
  const { q, schedule_status, tag_ids, health_status, connection_id, sink_id, hasFilters } =
    normalizePipelineFilters(options);
  return useQuery({
    queryKey: hasFilters
      ? [
          'pipeline-health-summary',
          { q, schedule_status, tag_ids, health_status, connection_id, sink_id },
        ]
      : ['pipeline-health-summary'],
    enabled,
    placeholderData: hasFilters ? keepPreviousData : undefined,
    ...(hasFilters ? { gcTime: SEARCH_QUERY_GC_TIME_MS } : {}),
    queryFn: ({ signal }) =>
      apiCall('get', '/pipelines/health-summary', {
        query: hasFilters
          ? { q, schedule_status, tag_ids, health_status, connection_id, sink_id }
          : undefined,
        signal,
      }),
    refetchInterval:
      connectionState === 'connected'
        ? false
        : (query) =>
            (query.state.data?.counts.running ?? 0) > 0
              ? import.meta.env.MODE === 'test'
                ? runPollIntervalMs
                : DEFAULT_RUN_POLL_INTERVAL_MS
              : false,
  });
}

export function usePipelineTags(enabled = true) {
  return useQuery({
    queryKey: ['pipeline-tags'],
    enabled,
    queryFn: ({ signal }) => apiCall('get', '/pipeline-tags', { signal }),
  });
}

export function useCreatePipelineTag() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreatePipelineTagRequest) => apiCall('post', '/pipeline-tags', { body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['pipeline-tags'] });
      void queryClient.invalidateQueries({ queryKey: ['pipelines'] });
    },
  });
}

export function useUpdatePipelineTag() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ tagId, body }: { tagId: string; body: UpdatePipelineTagRequest }) =>
      apiCall('patch', '/pipeline-tags/{id}', { path: { id: tagId }, body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['pipeline-tags'] });
      void queryClient.invalidateQueries({ queryKey: ['pipelines'] });
    },
  });
}

export function useDeletePipelineTag() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (tagId: string) =>
      apiCall('delete', '/pipeline-tags/{id}', { path: { id: tagId } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['pipeline-tags'] });
      void queryClient.invalidateQueries({ queryKey: ['pipelines'] });
    },
  });
}

export function useCreatePipeline() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreatePipelineRequest) => apiCall('post', '/pipelines', { body }),
    onSuccess: (created) =>
      invalidateResourceDependencies(queryClient, 'pipeline_created', [
        { queryKey: ['pipeline-timeline', created.id] },
      ]),
  });
}

export function useClonePipeline() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      sourcePipelineId,
      body,
    }: {
      sourcePipelineId: string;
      body: ClonePipelineRequest;
    }) => apiCall('post', '/pipelines/{id}/clone', { path: { id: sourcePipelineId }, body }),
    onSuccess: (cloned) =>
      invalidateResourceDependencies(queryClient, 'pipeline_created', [
        { queryKey: ['pipeline-timeline', cloned.id] },
      ]),
  });
}

export function useExportPipeline() {
  return useMutation({
    mutationFn: (pipelineId: string) =>
      apiCall('get', '/pipelines/{id}/export', { path: { id: pipelineId } }),
  });
}

export function useImportPipeline() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: ImportPipelineRequest) => apiCall('post', '/pipelines/import', { body }),
    onSuccess: (imported) =>
      invalidateResourceDependencies(queryClient, 'pipeline_created', [
        { queryKey: ['pipeline-timeline', imported.id] },
      ]),
  });
}

export function useBulkUpdatePipelineSchedule() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: BulkPipelineScheduleRequest) =>
      apiCall('post', '/pipelines/bulk-schedule', { body }),
    onSuccess: () =>
      invalidateResourceDependencies(queryClient, 'pipeline_schedule_updated', [
        { queryKey: ['pipeline-timeline'] },
      ]),
  });
}

export function useUpdatePipeline() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ pipelineId, body }: { pipelineId: string; body: UpdatePipelineRequest }) =>
      apiCall('patch', '/pipelines/{id}', { path: { id: pipelineId }, body }),
    onSuccess: (_data, variables) =>
      invalidateResourceDependencies(queryClient, 'pipeline_updated', [
        { queryKey: ['pipeline-timeline', variables.pipelineId] },
      ]),
  });
}

export function useDeletePipeline() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (pipelineId: string) =>
      apiCall('delete', '/pipelines/{id}', { path: { id: pipelineId } }),
    onSuccess: () => invalidateResourceDependencies(queryClient, 'pipeline_deleted'),
  });
}

export function useUpdatePipelineSchedule() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      pipelineId,
      body,
    }: {
      pipelineId: string;
      body: UpdatePipelineScheduleRequest;
    }) => apiCall('patch', '/pipelines/{id}/schedule', { path: { id: pipelineId }, body }),
    onSuccess: (_data, variables) =>
      invalidateResourceDependencies(queryClient, 'pipeline_schedule_updated', [
        { queryKey: ['pipeline-timeline', variables.pipelineId] },
      ]),
  });
}

export function useDryRunPipeline() {
  return useMutation({
    mutationFn: (pipelineId: string) =>
      apiCall('post', '/pipelines/{id}/dry-run', { path: { id: pipelineId } }),
  });
}

export function usePipelineSyncSummary(
  pipelineId: string | null,
  options?: { enabled?: boolean; limit?: number },
) {
  const connectionState = useRealtimeConnectionState();
  const limit = options?.limit ?? 8;
  return useQuery({
    queryKey: ['pipeline-sync-summary', pipelineId, limit],
    enabled: Boolean(pipelineId) && (options?.enabled ?? false),
    queryFn: ({ signal }) =>
      apiCall('get', '/pipelines/{id}/sync-summary', {
        path: { id: pipelineId ?? '' },
        query: { limit },
        signal,
      }),
    refetchInterval:
      connectionState === 'connected'
        ? false
        : (query) =>
            query.state.data?.runs.some(isRunActive)
              ? import.meta.env.MODE === 'test'
                ? runPollIntervalMs
                : DEFAULT_RUN_POLL_INTERVAL_MS
              : false,
  });
}

export type PipelineTimelineTimeframe = '24h' | '7d' | '30d' | 'all';

const TIMELINE_TIMEFRAME_DURATION_MS: Record<Exclude<PipelineTimelineTimeframe, 'all'>, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

export interface PipelineTimelineFilters {
  event_types?: PipelineTimelineCategory[];
  timeframe?: PipelineTimelineTimeframe;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

export function usePipelineTimeline(
  pipelineId: string | null,
  filters: PipelineTimelineFilters = {},
  options?: { enabled?: boolean },
) {
  const eventTypesParam =
    filters.event_types && filters.event_types.length > 0
      ? filters.event_types.join(',')
      : undefined;
  const limit = filters.limit ?? 25;
  const offset = filters.offset ?? 0;
  return useQuery({
    queryKey: [
      'pipeline-timeline',
      pipelineId,
      {
        event_types: eventTypesParam ?? null,
        timeframe: filters.timeframe ?? null,
        from: filters.from ?? null,
        to: filters.to ?? null,
        limit,
        offset,
      },
    ],
    enabled: Boolean(pipelineId) && (options?.enabled ?? false),
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => {
      let fromParam = filters.from;
      if (fromParam === undefined && filters.timeframe && filters.timeframe !== 'all') {
        fromParam = new Date(
          Date.now() - TIMELINE_TIMEFRAME_DURATION_MS[filters.timeframe],
        ).toISOString();
      }
      return apiCall('get', '/pipelines/{id}/timeline', {
        path: { id: pipelineId ?? '' },
        query: {
          event_types: eventTypesParam,
          from: fromParam,
          to: filters.to,
          limit,
          offset,
        },
        signal,
      });
    },
  });
}

export function usePipelineWatermarks(pipelineId: string | null, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: ['pipeline-watermarks', pipelineId],
    enabled: Boolean(pipelineId) && (options?.enabled ?? true),
    staleTime: 10_000,
    queryFn: ({ signal }) =>
      apiCall('get', '/pipelines/{id}/watermarks', {
        path: { id: pipelineId ?? '' },
        signal,
      }),
  });
}

export function useResetPipelineTableWatermark() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      pipelineId,
      schema,
      table,
    }: {
      pipelineId: string;
      schema: string;
      table: string;
    }) =>
      apiCall('delete', '/pipelines/{id}/watermarks/{schema}/{table}', {
        path: { id: pipelineId, schema, table },
      }),
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({
        queryKey: ['pipeline-watermarks', variables.pipelineId],
      });
    },
  });
}

export function useSetPipelineTableWatermark() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      pipelineId,
      schema,
      table,
      watermark_value,
      reason,
    }: {
      pipelineId: string;
      schema: string;
      table: string;
      watermark_value: string;
      reason?: string | null;
    }) =>
      apiCall('put', '/pipelines/{id}/watermarks/{schema}/{table}', {
        path: { id: pipelineId, schema, table },
        body: {
          watermark_value,
          ...(reason ? { reason } : {}),
        },
      }),
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({
        queryKey: ['pipeline-watermarks', variables.pipelineId],
      });
    },
  });
}

export interface RunListFilters {
  pipeline_id?: string;
  status?: RunStatus;
  q?: string;
  limit?: number;
  offset?: number;
  include_partitions?: boolean;
  from?: string;
  to?: string;
}

export function useStartRun() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ pipelineId, body }: { pipelineId: string; body: StartRunRequest }) =>
      apiCall('post', '/pipelines/{id}/runs', { path: { id: pipelineId }, body }),
    onSuccess: (run, variables) => {
      queryClient.setQueryData(['runs', run.id], run);
      void invalidateRunsList(queryClient);
      invalidatePipelineRunCaches(queryClient, run.pipeline_id ?? variables.pipelineId);
      void queryClient.invalidateQueries({ queryKey: ['pipeline-health-summary'] });
    },
  });
}

export function useClearPipeline() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ pipelineId, body }: { pipelineId: string; body?: ClearPipelineRequest }) =>
      apiCall('post', '/pipelines/{id}/clear', {
        path: { id: pipelineId },
        body: body ?? {},
      }),
    onSuccess: (run, variables) => {
      queryClient.setQueryData(['runs', run.id], run);
      void invalidateRunsList(queryClient);
      invalidatePipelineRunCaches(queryClient, run.pipeline_id ?? variables.pipelineId, {
        includeTimeline: false,
      });
      void queryClient.invalidateQueries({ queryKey: ['pipeline-health-summary'] });
    },
  });
}

export function isRunActive(run: Pick<Run, 'status'>): boolean {
  return isActiveRunStatus(run.status);
}

const DEFAULT_RUN_POLL_INTERVAL_MS = 2000;

let runPollIntervalMs = DEFAULT_RUN_POLL_INTERVAL_MS;

/**
 * Tests shorten the poll interval instead of waiting on real time.
 * @testOnly
 */
export function setRunPollIntervalMs(ms: number): void {
  runPollIntervalMs = ms;
}

/** Current active-run poll interval (also read by mock worker progression). */
export function getRunPollIntervalMs(): number {
  return import.meta.env.MODE === 'test' ? runPollIntervalMs : DEFAULT_RUN_POLL_INTERVAL_MS;
}

export function useRuns(filters: RunListFilters = {}, options?: { enabled?: boolean }) {
  const connectionState = useRealtimeConnectionState();
  return useQuery({
    queryKey: ['runs', 'list', filters],
    enabled: options?.enabled ?? true,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      apiCall('get', '/runs', {
        query: {
          pipeline_id: filters.pipeline_id,
          status: filters.status,
          q: filters.q,
          limit: filters.limit,
          offset: filters.offset,
          include_partitions: filters.include_partitions,
          from: filters.from,
          to: filters.to,
        },
        signal,
      }),
    refetchInterval:
      connectionState === 'connected'
        ? false
        : (query) =>
            query.state.data?.runs.some(isRunActive)
              ? import.meta.env.MODE === 'test'
                ? runPollIntervalMs
                : DEFAULT_RUN_POLL_INTERVAL_MS
              : false,
  });
}

export function useRun(runId: string | null) {
  const connectionState = useRealtimeConnectionState();
  return useQuery({
    queryKey: ['runs', runId],
    enabled: Boolean(runId),
    queryFn: ({ signal }) => apiCall('get', '/runs/{id}', { path: { id: runId ?? '' }, signal }),
    refetchInterval:
      connectionState === 'connected'
        ? false
        : (query) =>
            query.state.data && isRunActive(query.state.data)
              ? import.meta.env.MODE === 'test'
                ? runPollIntervalMs
                : DEFAULT_RUN_POLL_INTERVAL_MS
              : false,
  });
}

export function useAbortRun() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ runId, body }: { runId: string; body: AbortRunRequest }) =>
      apiCall('post', '/runs/{id}/abort', { path: { id: runId }, body }),
    onSuccess: (run) => {
      queryClient.setQueryData(['runs', run.id], run);
      void invalidateRunsList(queryClient);
      void queryClient.invalidateQueries({ queryKey: ['runs', run.id, 'logs'] });
      invalidatePipelineRunCaches(queryClient, run.pipeline_id);
      void queryClient.invalidateQueries({ queryKey: ['pipeline-health-summary'] });
    },
  });
}

export function useRetryFailedPartitions() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ runId, body }: { runId: string; body?: RetryFailedPartitionsRequest }) =>
      apiCall('post', '/runs/{id}/retry-failed', { path: { id: runId }, body: body ?? {} }),
    onSuccess: (run) => {
      queryClient.setQueryData(['runs', run.id], run);
      void invalidateRunsList(queryClient);
      void queryClient.invalidateQueries({ queryKey: ['runs', run.id, 'logs'] });
      invalidatePipelineRunCaches(queryClient, run.pipeline_id);
      void queryClient.invalidateQueries({ queryKey: ['pipeline-health-summary'] });
    },
  });
}

export function useResetPartitionCheckpoint() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ runId, partitionId }: { runId: string; partitionId: string }) =>
      apiCall('post', '/runs/{id}/partitions/{partition_id}/reset-checkpoint', {
        path: { id: runId, partition_id: partitionId },
      }),
    onSuccess: (run) => {
      queryClient.setQueryData(['runs', run.id], run);
      void invalidateRunsList(queryClient);
      void queryClient.invalidateQueries({ queryKey: ['pipeline-timeline'] });
    },
  });
}

export function useComplianceReport(runId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ['runs', runId, 'compliance-report'],
    enabled: Boolean(runId) && enabled,
    queryFn: ({ signal }) =>
      apiCall('get', '/runs/{id}/compliance-report', { path: { id: runId ?? '' }, signal }),
  });
}

export function useRunPrivacyReport(runId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ['runs', runId, 'privacy-report'],
    enabled: Boolean(runId) && enabled,
    retry: (failureCount, error) => {
      if (error && typeof error === 'object' && 'status' in error && error.status === 404) {
        return false;
      }
      return shouldRetryQuery(failureCount, error);
    },
    queryFn: ({ signal }) =>
      apiCall('get', '/runs/{id}/privacy-report', { path: { id: runId ?? '' }, signal }),
  });
}

export function useRunLineage(runId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ['runs', runId, 'lineage'],
    enabled: Boolean(runId) && enabled,
    queryFn: ({ signal }) =>
      apiCall('get', '/runs/{id}/lineage', { path: { id: runId ?? '' }, signal }),
  });
}

export interface RunLogsFilterParams {
  mode?: RunLogMode;
  partition_id?: string;
  attempt?: number;
  level?: RunLogLevel;
  q?: string;
  cursor?: number;
  limit?: number;
}

export function useRunLogs(
  runId: string | null,
  filters: RunLogsFilterParams,
  enabled: boolean,
  isActiveRun: boolean,
) {
  const connectionState = useRealtimeConnectionState();
  const trimmedQ = filters.q?.trim() || undefined;
  const isDiagnostic = filters.mode === 'diagnostic';
  const hasFilters = Boolean(
    trimmedQ || filters.partition_id || filters.attempt !== undefined || filters.level,
  );
  return useQuery({
    queryKey: ['runs', runId, 'logs', filters],
    enabled: Boolean(runId) && enabled,
    placeholderData: (previousData: RunLogsResponse | undefined, previousQuery) => {
      if (isDiagnostic) return undefined;
      const prevFilters = previousQuery?.queryKey[3] as RunLogsFilterParams | undefined;
      if (previousQuery?.queryKey[1] === runId && prevFilters?.mode === filters.mode) {
        return keepPreviousData(previousData);
      }
      return undefined;
    },
    ...(isDiagnostic
      ? { gcTime: 0, staleTime: 0 }
      : hasFilters
        ? { gcTime: SEARCH_QUERY_GC_TIME_MS }
        : {}),
    queryFn: ({ signal }) =>
      apiCall('get', '/runs/{id}/logs', {
        path: { id: runId ?? '' },
        query: {
          mode: filters.mode,
          partition_id: filters.partition_id || undefined,
          attempt: filters.attempt,
          level: filters.level,
          q: trimmedQ,
          cursor: filters.cursor,
          limit: filters.limit,
        },
        signal,
      }),
    refetchInterval:
      isDiagnostic || connectionState === 'connected'
        ? false
        : isActiveRun
          ? import.meta.env.MODE === 'test'
            ? runPollIntervalMs
            : DEFAULT_RUN_POLL_INTERVAL_MS
          : false,
  });
}

export function useDownloadRunLogs() {
  return useMutation({
    mutationFn: ({
      runId,
      format = 'text',
      mode,
    }: {
      runId: string;
      format?: 'text' | 'jsonl';
      mode?: RunLogMode;
    }) =>
      apiDownload('get', '/runs/{id}/logs/download', {
        path: { id: runId },
        query: { format, ...(mode ? { mode } : {}) },
        accept: format === 'jsonl' ? 'application/x-ndjson' : 'text/plain',
      }),
  });
}

// ---------------------------------------------------------------------------------------------
// Post-Quantum Cryptography, Users, Roles, Permissions & Audit Log
// ---------------------------------------------------------------------------------------------

export { usePqcKeys } from './pqcKeys';

export function useRotatePqcKeys() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: RotatePqcKeysRequest) =>
      apiCall('post', '/crypto/pqc-keys/rotate', { body }),
    onSuccess: (updated) => {
      queryClient.setQueryData(['crypto', 'pqc-keys'], updated);
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Envelope-encrypted Keys & Secrets (ADR 0008)
// ---------------------------------------------------------------------------------------------

export function useKeys(enabled = true) {
  return useQuery({
    queryKey: ['keys'],
    enabled,
    queryFn: ({ signal }) => apiCall('get', '/keys', { signal }),
  });
}

export function useCredentialKeys(enabled = true) {
  return useQuery({
    queryKey: ['connections', 'credential-keys'],
    enabled,
    queryFn: ({ signal }) => apiCall('get', '/connections/credential-keys', { signal }),
  });
}

export function useKeyMetadata(enabled = true) {
  return useQuery({
    queryKey: ['keys', 'metadata'],
    enabled,
    queryFn: ({ signal }) => apiCall('get', '/keys/metadata', { signal }),
  });
}

export function useValidateExternalSecretRef() {
  return useMutation({
    mutationFn: (body: ValidateExternalSecretRefRequest) =>
      apiCall('post', '/keys/validate-external-ref', { body }),
  });
}

function invalidateKeyQueries(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: ['keys'] });
  void queryClient.invalidateQueries({ queryKey: ['connections', 'credential-keys'] });
  void queryClient.invalidateQueries({ queryKey: ['audit'] });
}

export function useCreateKey() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateSecretRequest) => apiCall('post', '/keys', { body }),
    onSuccess: () => {
      invalidateKeyQueries(queryClient);
    },
  });
}

export function useUpdateKey() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ secretId, body }: { secretId: string; body: UpdateSecretRequest }) =>
      apiCall('patch', '/keys/{id}', { path: { id: secretId }, body }),
    onSuccess: () => {
      invalidateKeyQueries(queryClient);
    },
  });
}

export function useDeleteKey() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (secretId: string) => apiCall('delete', '/keys/{id}', { path: { id: secretId } }),
    onSuccess: () => {
      invalidateKeyQueries(queryClient);
    },
  });
}

export function useRotateKey() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ secretId, body }: { secretId: string; body: RotateSecretRequest }) =>
      apiCall('post', '/keys/{id}/rotate', { path: { id: secretId }, body }),
    onSuccess: () => {
      invalidateKeyQueries(queryClient);
    },
  });
}

export function usePermissions(enabled = true) {
  return useQuery({
    queryKey: ['permissions'],
    enabled,
    queryFn: ({ signal }) => apiCall('get', '/permissions', { signal }),
    staleTime: 5 * 60_000,
  });
}

export function useUsers(enabled = true) {
  return useQuery({
    queryKey: ['users'],
    enabled,
    queryFn: ({ signal }) => apiCall('get', '/users', { signal }),
  });
}

export function useCreateUser() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateUserRequest) => apiCall('post', '/users', { body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['roles'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      void invalidateGovernanceReadiness(queryClient);
    },
  });
}

export function useUpdateUser() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, body }: { userId: string; body: UpdateUserRequest }) =>
      apiCall('patch', '/users/{id}', { path: { id: userId }, body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['roles'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      void invalidateGovernanceReadiness(queryClient);
    },
  });
}

export function useResetUserPassword() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, body }: { userId: string; body: ResetPasswordRequest }) =>
      apiCall('post', '/users/{id}/reset-password', { path: { id: userId }, body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useRevokeUserSessions() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (userId: string) =>
      apiCall('post', '/users/{id}/revoke-sessions', { path: { id: userId } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useScimTokens(enabled = true) {
  return useQuery({
    queryKey: ['scim', 'tokens'],
    enabled,
    queryFn: ({ signal }) => apiCall('get', '/scim/tokens', { signal }),
  });
}

export function useCreateScimToken() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateScimTokenRequest) => apiCall('post', '/scim/tokens', { body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['scim', 'tokens'] });
      void queryClient.invalidateQueries({ queryKey: ['scim', 'activity'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useRevokeScimToken() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (tokenId: string) =>
      apiCall('delete', '/scim/tokens/{id}', { path: { id: tokenId } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['scim', 'tokens'] });
      void queryClient.invalidateQueries({ queryKey: ['scim', 'activity'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useScimGroups(enabled = true) {
  return useQuery({
    queryKey: ['scim', 'groups'],
    enabled,
    queryFn: ({ signal }) => apiCall('get', '/scim/groups', { signal }),
  });
}

export function useUpdateScimGroupMapping() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ groupId, mapped_role }: { groupId: string } & UpdateScimGroupMappingRequest) =>
      apiCall('put', '/scim/groups/{id}/mapping', {
        path: { id: groupId },
        body: { mapped_role },
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['scim', 'groups'] });
      void queryClient.invalidateQueries({ queryKey: ['scim', 'activity'] });
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['roles'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useScimActivity(limit = 25, enabled = true) {
  return useQuery({
    queryKey: ['scim', 'activity', limit],
    enabled,
    queryFn: ({ signal }) => apiCall('get', '/scim/activity', { query: { limit }, signal }),
  });
}

export function useDeleteUser() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (userId: string) => apiCall('delete', '/users/{id}', { path: { id: userId } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['roles'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      void invalidateGovernanceReadiness(queryClient);
    },
  });
}

export function useUserInvitations(enabled = true) {
  return useQuery({
    queryKey: ['users', 'invitations'],
    enabled,
    queryFn: ({ signal }) => apiCall('get', '/users/invitations', { signal }),
  });
}

export function useCreateUserInvitation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateUserInvitationRequest) =>
      apiCall('post', '/users/invitations', { body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['users', 'invitations'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useResendUserInvitation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (invitationId: string) =>
      apiCall('post', '/users/invitations/{id}/resend', { path: { id: invitationId } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['users', 'invitations'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useRevokeUserInvitation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (invitationId: string) =>
      apiCall('post', '/users/invitations/{id}/revoke', { path: { id: invitationId } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['users', 'invitations'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useRoles(enabled = true) {
  return useQuery({
    queryKey: ['roles'],
    enabled,
    queryFn: ({ signal }) => apiCall('get', '/roles', { signal }),
  });
}

export function useCreateRole() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateRoleRequest) => apiCall('post', '/roles', { body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['roles'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useUpdateRole() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ roleId, body }: { roleId: string; body: UpdateRoleRequest }) =>
      apiCall('patch', '/roles/{id}', { path: { id: roleId }, body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['roles'] });
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      void invalidateGovernanceReadiness(queryClient);
    },
  });
}

export function useDeleteRole() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (roleId: string) => apiCall('delete', '/roles/{id}', { path: { id: roleId } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['roles'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      void invalidateGovernanceReadiness(queryClient);
    },
  });
}

export function useGroups(enabled = true) {
  return useQuery({
    queryKey: ['groups'],
    enabled,
    queryFn: ({ signal }) => apiCall('get', '/groups', { signal }),
  });
}

export function useCreateGroup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateGroupRequest) => apiCall('post', '/groups', { body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['groups'] });
      void queryClient.invalidateQueries({ queryKey: ['roles'] });
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useUpdateGroup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ groupId, body }: { groupId: string; body: UpdateGroupRequest }) =>
      apiCall('patch', '/groups/{id}', { path: { id: groupId }, body }),
    onSuccess: (updated) => {
      queryClient.setQueryData<UserGroupRecord[]>(['groups'], (prev) =>
        prev?.map((g) => (g.id === updated.id ? updated : g)),
      );
      void queryClient.invalidateQueries({ queryKey: ['groups'] });
      void queryClient.invalidateQueries({ queryKey: ['roles'] });
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      void invalidateGovernanceReadiness(queryClient);
    },
  });
}

export function useDeleteGroup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (groupId: string) => apiCall('delete', '/groups/{id}', { path: { id: groupId } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['groups'] });
      void queryClient.invalidateQueries({ queryKey: ['roles'] });
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      void invalidateGovernanceReadiness(queryClient);
    },
  });
}

export function useAddGroupMember() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ groupId, body }: { groupId: string; body: AddGroupMemberRequest }) =>
      apiCall('post', '/groups/{id}/members', { path: { id: groupId }, body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['groups'] });
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      void invalidateGovernanceReadiness(queryClient);
    },
  });
}

export function useRemoveGroupMember() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ groupId, userId }: { groupId: string; userId: string }) =>
      apiCall('delete', '/groups/{id}/members/{user_id}', {
        path: { id: groupId, user_id: userId },
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['groups'] });
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      void invalidateGovernanceReadiness(queryClient);
    },
  });
}

export type AuditStatus = 'succeeded' | 'failed';

export interface AuditLogFilterParams {
  actor_id?: string;
  actor_role?: string;
  action?: string;
  status?: AuditStatus;
  resource_kind?: string;
  resource_id?: string;
  from?: string;
  to?: string;
}

export type AuditSortOrder = 'asc' | 'desc';

export interface AuditLogPageParams extends AuditLogFilterParams {
  limit?: number;
  offset?: number;
  order?: AuditSortOrder;
}

function compactAuditQuery(params?: AuditLogPageParams): AuditLogPageParams | undefined {
  if (!params) return undefined;
  const query: AuditLogPageParams = {};
  if (params.limit !== undefined) query.limit = params.limit;
  if (params.offset !== undefined) query.offset = params.offset;
  if (params.order !== undefined) query.order = params.order;
  if (params.actor_id?.trim()) query.actor_id = params.actor_id.trim();
  if (params.actor_role?.trim()) query.actor_role = params.actor_role.trim();
  if (params.action?.trim()) query.action = params.action.trim();
  if (params.status) query.status = params.status;
  if (params.resource_kind?.trim()) query.resource_kind = params.resource_kind.trim();
  if (params.resource_id?.trim()) query.resource_id = params.resource_id.trim();
  if (params.from?.trim()) query.from = params.from.trim();
  if (params.to?.trim()) query.to = params.to.trim();
  return Object.keys(query).length > 0 ? query : undefined;
}

function extractAuditQueryKeyFilters(queryKey: readonly unknown[] | undefined): {
  offset?: number;
  action?: string;
  resource_id?: string;
} {
  const raw = queryKey?.[1];
  if (typeof raw !== 'object' || raw === null) {
    return {};
  }
  const offset = 'offset' in raw && typeof raw.offset === 'number' ? raw.offset : undefined;
  const action = 'action' in raw && typeof raw.action === 'string' ? raw.action : undefined;
  const resource_id =
    'resource_id' in raw && typeof raw.resource_id === 'string' ? raw.resource_id : undefined;
  return { offset, action, resource_id };
}

type AuditLogResponse = Awaited<ReturnType<typeof apiCall<'/audit', 'get'>>>;

export function useAuditLog(enabled = true, params?: AuditLogPageParams) {
  const query = compactAuditQuery(params);
  const hasFilters = Boolean(
    query?.actor_id ||
    query?.actor_role ||
    query?.action ||
    query?.status ||
    query?.resource_kind ||
    query?.resource_id ||
    query?.from ||
    query?.to,
  );
  return useQuery({
    queryKey: ['audit', query ?? {}],
    enabled,
    placeholderData: (previousData: AuditLogResponse | undefined, previousQuery) => {
      if (!previousData) {
        return undefined;
      }
      const prev = extractAuditQueryKeyFilters(previousQuery?.queryKey);
      const prevOffset = prev.offset ?? previousData.offset;
      const nextOffset = query?.offset ?? 0;
      const isOffsetChange = prevOffset !== nextOffset;
      const isTextFilterChange =
        prev.action !== query?.action || prev.resource_id !== query?.resource_id;
      return !isOffsetChange || isTextFilterChange ? keepPreviousData(previousData) : undefined;
    },
    ...(hasFilters ? { gcTime: SEARCH_QUERY_GC_TIME_MS } : {}),
    queryFn: ({ signal }) =>
      apiCall('get', '/audit', {
        query,
        signal,
      }),
  });
}

export function useExportAuditLog() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      format,
      filters,
    }: {
      format: 'csv' | 'json';
      filters?: AuditLogFilterParams;
    }) => {
      const compact = compactAuditQuery(filters);
      return apiDownload('get', '/audit/export', {
        query: {
          format,
          actor_id: compact?.actor_id,
          actor_role: compact?.actor_role,
          action: compact?.action,
          status: compact?.status,
          resource_kind: compact?.resource_kind,
          resource_id: compact?.resource_id,
          from: compact?.from,
          to: compact?.to,
        },
        accept: format === 'json' ? 'application/json' : 'text/csv',
      });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useVerifyAuditLog() {
  return useMutation({
    mutationFn: () => apiCall('get', '/audit/verify'),
  });
}

// ---------------------------------------------------------------------------------------------
// Workspace data usage report & CSV export
// ---------------------------------------------------------------------------------------------

export interface UsageQueryFilters {
  from?: string;
  to?: string;
  pipeline_id?: string;
  connection_id?: string;
  sink_id?: string;
  include_non_committed?: boolean;
}

function compactUsageQuery(filters?: UsageQueryFilters): UsageQueryFilters | undefined {
  if (!filters) return undefined;
  const out: UsageQueryFilters = {};
  if (filters.from?.trim()) out.from = filters.from.trim();
  if (filters.to?.trim()) out.to = filters.to.trim();
  if (filters.pipeline_id?.trim()) out.pipeline_id = filters.pipeline_id.trim();
  if (filters.connection_id?.trim()) out.connection_id = filters.connection_id.trim();
  if (filters.sink_id?.trim()) out.sink_id = filters.sink_id.trim();
  if (filters.include_non_committed) out.include_non_committed = true;
  return Object.keys(out).length > 0 ? out : undefined;
}

function extractUsageQueryKeyScope(queryKey: readonly unknown[] | undefined): {
  from?: string;
  to?: string;
  pipeline_id?: string;
  connection_id?: string;
  sink_id?: string;
  include_non_committed: boolean;
} {
  const raw = queryKey?.[2];
  if (typeof raw !== 'object' || raw === null) {
    return { include_non_committed: false };
  }
  const from = 'from' in raw && typeof raw.from === 'string' ? raw.from : undefined;
  const to = 'to' in raw && typeof raw.to === 'string' ? raw.to : undefined;
  const pipeline_id =
    'pipeline_id' in raw && typeof raw.pipeline_id === 'string' ? raw.pipeline_id : undefined;
  const connection_id =
    'connection_id' in raw && typeof raw.connection_id === 'string' ? raw.connection_id : undefined;
  const sink_id = 'sink_id' in raw && typeof raw.sink_id === 'string' ? raw.sink_id : undefined;
  const include_non_committed =
    'include_non_committed' in raw && raw.include_non_committed === true;
  return { from, to, pipeline_id, connection_id, sink_id, include_non_committed };
}

type UsageSummaryApiResponse = Awaited<ReturnType<typeof apiCall<'/usage/summary', 'get'>>>;

export function useUsageSummary(
  filters?: UsageQueryFilters,
  options?: { enabled?: boolean; placeholderScope?: string },
) {
  const compact = compactUsageQuery(filters);
  const placeholderScope = options?.placeholderScope;
  return useQuery({
    queryKey: ['usage', 'summary', compact ?? {}],
    meta: placeholderScope ? { usagePlaceholderScope: placeholderScope } : undefined,
    placeholderData: (previousData: UsageSummaryApiResponse | undefined, previousQuery) => {
      if (!previousData) {
        return undefined;
      }
      if (placeholderScope !== undefined) {
        const prevScope =
          typeof previousQuery?.meta?.usagePlaceholderScope === 'string'
            ? previousQuery.meta.usagePlaceholderScope
            : undefined;
        return prevScope === placeholderScope ? previousData : undefined;
      }
      const prev = extractUsageQueryKeyScope(previousQuery?.queryKey);
      const sameScope =
        prev.from === compact?.from &&
        prev.to === compact?.to &&
        prev.pipeline_id === compact?.pipeline_id &&
        prev.connection_id === compact?.connection_id &&
        prev.sink_id === compact?.sink_id &&
        prev.include_non_committed === Boolean(compact?.include_non_committed);
      return sameScope ? previousData : undefined;
    },
    queryFn: ({ signal }) =>
      apiCall('get', '/usage/summary', {
        query: compact,
        signal,
      }),
    enabled: options?.enabled ?? true,
  });
}

export function useExportUsageReport() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (filters?: UsageQueryFilters) => {
      const compact = compactUsageQuery(filters);
      return apiDownload('get', '/usage/export', {
        query: compact,
        accept: 'text/csv',
      });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Active interactive sessions (Account Settings)
// ---------------------------------------------------------------------------------------------

export function useActiveSessions() {
  return useQuery({
    queryKey: ['auth', 'sessions'],
    queryFn: ({ signal }) => apiCall('get', '/auth/sessions', { signal }),
  });
}

export function useRevokeSession() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (sessionId: string) =>
      apiCall('delete', '/auth/sessions/{id}', { path: { id: sessionId } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['auth', 'sessions'] });
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useLogoutOtherSessions() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => apiCall('post', '/auth/logout-all', {}),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['auth', 'sessions'] });
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Personal API tokens (Account Settings)
// ---------------------------------------------------------------------------------------------

export function useApiTokens() {
  return useQuery({
    queryKey: ['auth', 'tokens'],
    queryFn: ({ signal }) => apiCall('get', '/auth/tokens', { signal }),
  });
}

export function useCreateApiToken() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateApiTokenRequest) => apiCall('post', '/auth/tokens', { body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['auth', 'tokens'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useRevokeApiToken() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (tokenId: string) =>
      apiCall('delete', '/auth/tokens/{id}', { path: { id: tokenId } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['auth', 'tokens'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Workspace OAuth2 Applications (Users & Access)
// ---------------------------------------------------------------------------------------------

export function useOAuthApplications(enabled = true) {
  return useQuery({
    queryKey: ['auth', 'applications'],
    enabled,
    queryFn: ({ signal }) => apiCall('get', '/auth/applications', { signal }),
  });
}

export function useCreateOAuthApplication() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateOAuthApplicationRequest) =>
      apiCall('post', '/auth/applications', { body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['auth', 'applications'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useUpdateOAuthApplication() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: UpdateOAuthApplicationRequest }) =>
      apiCall('patch', '/auth/applications/{id}', { path: { id }, body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['auth', 'applications'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useRotateOAuthApplicationSecret() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: RotateOAuthApplicationSecretRequest }) =>
      apiCall('post', '/auth/applications/{id}/rotate-secret', { path: { id }, body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['auth', 'applications'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useRevokeOAuthApplication() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiCall('delete', '/auth/applications/{id}', { path: { id } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['auth', 'applications'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useWorkspaceSignupSettings(enabled = true) {
  return useQuery({
    queryKey: ['settings', 'signup'],
    enabled,
    queryFn: ({ signal }) => apiCall('get', '/settings/signup', { signal }),
  });
}

export function useUpdateWorkspaceSignupSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateWorkspaceSignupSettingsRequest) =>
      apiCall('put', '/settings/signup', { body }),
    onSuccess: (updated) => {
      queryClient.setQueryData(['settings', 'signup'], updated);
      void queryClient.invalidateQueries({ queryKey: ['settings', 'signup'] });
      void queryClient.invalidateQueries({ queryKey: ['auth', 'signup', 'status'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Outbound notifications (SMTP relay, webhook, Slack, & email channels + recent deliveries)
// ---------------------------------------------------------------------------------------------

export function useWorkspaceSmtpSettings(enabled = true) {
  return useQuery({
    queryKey: ['notifications', 'smtp'],
    enabled,
    queryFn: ({ signal }) => apiCall('get', '/notifications/smtp', { signal }),
  });
}

export function useUpdateWorkspaceSmtpSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateWorkspaceSmtpSettingsRequest) =>
      apiCall('put', '/notifications/smtp', { body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['notifications', 'smtp'] });
      void queryClient.invalidateQueries({ queryKey: ['keys'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useClearWorkspaceSmtpSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => apiCall('delete', '/notifications/smtp', {}),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['notifications', 'smtp'] });
      void queryClient.invalidateQueries({ queryKey: ['keys'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useTestWorkspaceSmtpSettings() {
  return useMutation({
    mutationFn: (body: TestWorkspaceSmtpSettingsRequest) =>
      apiCall('post', '/notifications/smtp/test', { body }),
  });
}

export function useNotificationChannels(enabled = true) {
  return useQuery({
    queryKey: ['notifications', 'channels'],
    enabled,
    queryFn: ({ signal }) => apiCall('get', '/notifications/channels', { signal }),
  });
}

export function useCreateNotificationChannel() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateNotificationChannelRequest) =>
      apiCall('post', '/notifications/channels', { body }),
    onSuccess: () => invalidateResourceDependencies(queryClient, 'notification_channel_mutated'),
  });
}

export function useUpdateNotificationChannel() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: UpdateNotificationChannelRequest }) =>
      apiCall('patch', '/notifications/channels/{id}', { path: { id }, body }),
    onSuccess: () => invalidateResourceDependencies(queryClient, 'notification_channel_mutated'),
  });
}

export function useDeleteNotificationChannel() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiCall('delete', '/notifications/channels/{id}', { path: { id } }),
    onSuccess: () => invalidateResourceDependencies(queryClient, 'notification_channel_mutated'),
  });
}

export function useTestNotificationChannel() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiCall('post', '/notifications/channels/{id}/test', { path: { id } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['notifications', 'deliveries'] });
    },
  });
}

export function useTestNotificationChannelDraft() {
  return useMutation({
    mutationFn: (body: TestNotificationChannelDraftRequest) =>
      apiCall('post', '/notifications/channels/test', { body }),
  });
}

export function useRetryNotificationDelivery() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiCall('post', '/notifications/deliveries/{id}/retry', { path: { id } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['notifications', 'deliveries'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useNotificationDeliveries(
  enabled = true,
  params?: { channel_id?: string; limit?: number },
) {
  return useQuery({
    queryKey: ['notifications', 'deliveries', params ?? {}],
    enabled,
    queryFn: ({ signal }) =>
      apiCall('get', '/notifications/deliveries', {
        query: {
          ...(params?.channel_id ? { channel_id: params.channel_id } : {}),
          ...(params?.limit ? { limit: params.limit } : {}),
        },
        signal,
      }),
  });
}

export function useOidcAdminConfig(enabled = true) {
  return useQuery({
    queryKey: ['auth', 'oidc', 'config'],
    enabled,
    queryFn: ({ signal }) =>
      apiCall('get', '/auth/oidc/config', {
        signal,
      }),
  });
}

// ---------------------------------------------------------------------------------------------
// Multi-tenant Workspaces
// ---------------------------------------------------------------------------------------------

export function useWorkspaceDetail(workspaceId: string | null, enabled = true) {
  return useQuery({
    queryKey: ['workspaces', 'detail', workspaceId],
    enabled: enabled && Boolean(workspaceId),
    queryFn: ({ signal }) =>
      apiCall('get', '/workspaces/{id}', {
        path: { id: workspaceId! },
        signal,
      }),
  });
}

export function useCreateWorkspace() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateWorkspaceRequest) => apiCall('post', '/workspaces', { body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['workspaces'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useUpdateWorkspace() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: UpdateWorkspaceRequest }) =>
      apiCall('patch', '/workspaces/{id}', { path: { id }, body }),
    onSuccess: (_, { id }) => {
      void queryClient.invalidateQueries({ queryKey: ['workspaces'] });
      void queryClient.invalidateQueries({ queryKey: ['workspaces', 'detail', id] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useSetWorkspaceMemberRoles() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      workspaceId,
      userId,
      body,
    }: {
      workspaceId: string;
      userId: string;
      body: SetWorkspaceMemberRolesRequest;
    }) =>
      apiCall('put', '/workspaces/{id}/members/{user_id}', {
        path: { id: workspaceId, user_id: userId },
        body,
      }),
    onSuccess: (_, { workspaceId }) => {
      void queryClient.invalidateQueries({ queryKey: ['workspaces'] });
      void queryClient.invalidateQueries({ queryKey: ['workspaces', 'detail', workspaceId] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useRemoveWorkspaceMember() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ workspaceId, userId }: { workspaceId: string; userId: string }) =>
      apiCall('delete', '/workspaces/{id}/members/{user_id}', {
        path: { id: workspaceId, user_id: userId },
      }),
    onSuccess: (_, { workspaceId }) => {
      void queryClient.invalidateQueries({ queryKey: ['workspaces'] });
      void queryClient.invalidateQueries({ queryKey: ['workspaces', 'detail', workspaceId] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useSetWorkspaceGroupRoles() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      workspaceId,
      groupId,
      body,
    }: {
      workspaceId: string;
      groupId: string;
      body: SetWorkspaceGroupRolesRequest;
    }) =>
      apiCall('put', '/workspaces/{id}/groups/{group_id}', {
        path: { id: workspaceId, group_id: groupId },
        body,
      }),
    onSuccess: (_, { workspaceId }) => {
      void queryClient.invalidateQueries({ queryKey: ['workspaces'] });
      void queryClient.invalidateQueries({ queryKey: ['workspaces', 'detail', workspaceId] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}

export function useRemoveWorkspaceGroup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ workspaceId, groupId }: { workspaceId: string; groupId: string }) =>
      apiCall('delete', '/workspaces/{id}/groups/{group_id}', {
        path: { id: workspaceId, group_id: groupId },
      }),
    onSuccess: (_, { workspaceId }) => {
      void queryClient.invalidateQueries({ queryKey: ['workspaces'] });
      void queryClient.invalidateQueries({ queryKey: ['workspaces', 'detail', workspaceId] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });
}
