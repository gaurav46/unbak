import { useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiCall } from '../api/client';
import { CONNECTIONS_HYDRATION_STALE_TIME_MS, usePipelines, usePolicies } from '../api/hooks';
import type { ClassificationSuggestion, Connection, Policy } from '../api/types';
import type { AppRoute } from './router';
import type { ScreenId } from './screenMeta';

export type GovernanceStageId =
  'connections' | 'catalog' | 'classifications' | 'policies' | 'approvals' | 'pipelines';

export interface GovernanceStageDefinition {
  readonly id: GovernanceStageId;
  readonly label: string;
}

export const GOVERNANCE_STAGES: readonly GovernanceStageDefinition[] = [
  { id: 'connections', label: 'Connections' },
  { id: 'catalog', label: 'Catalog' },
  { id: 'classifications', label: 'Classification' },
  { id: 'policies', label: 'Policy' },
  { id: 'approvals', label: 'Approvals' },
  { id: 'pipelines', label: 'Pipelines' },
];

export type GovernanceStageCompletion = Readonly<Record<GovernanceStageId, boolean>>;

interface GovernanceStageCompletionInput {
  hasConnections: boolean;
  hasSnapshots: boolean;
  hasReviewedClassifications: boolean;
  hasPolicies: boolean;
  hasApprovedPolicy: boolean;
  hasPipelines: boolean;
}

/**
 * Pure computation of per-stage completion booleans for the 6-stage governance workflow bar,
 * aligned with `computeOnboardingState`. Unloaded/empty workspace data defaults to all false.
 */
function computeGovernanceStageCompletion(
  input: GovernanceStageCompletionInput,
): GovernanceStageCompletion {
  const {
    hasConnections,
    hasSnapshots,
    hasReviewedClassifications,
    hasPolicies,
    hasApprovedPolicy,
    hasPipelines,
  } = input;

  return {
    connections: hasConnections,
    catalog: hasSnapshots,
    classifications: hasSnapshots && (hasPolicies || hasReviewedClassifications),
    policies: hasPolicies,
    approvals: hasApprovedPolicy,
    pipelines: hasPipelines,
  };
}

function hasAnyApprovedPolicy(policies: readonly Policy[]): boolean {
  return policies.some(
    (policy) =>
      policy.latest_approved_version != null || policy.latest_version_state === 'approved',
  );
}

export interface UseGovernanceStageReadinessOptions {
  /** Gates underlying workspace queries (e.g., `canReadCatalog`). Defaults to `true`. */
  enabled?: boolean;
  /** Optional hint from screens that already subscribe to snapshot classification suggestions. */
  hasReviewedClassifications?: boolean;
  /** Optional live connection presence from screens that subscribe to `useConnections`. */
  hasConnectionsOverride?: boolean;
  /** Optional live snapshot presence from screens that subscribe to per-connection snapshots. */
  hasSnapshotsOverride?: boolean;
  /**
   * Set to `false` on screens like `ApprovalsScreen` that already fetch `/approvals/queue`
   * and intentionally avoid emitting a separate `GET /policies` request.
   */
  fetchPolicies?: boolean;
  /** Optional policy list already loaded by the host screen (used when `fetchPolicies` is false). */
  policiesOverride?: readonly Policy[];
  /** Optional approval completion hint when the host screen already inspects policy versions. */
  hasApprovedPolicyOverride?: boolean;
  /** Optional settled flag from host screen when `fetchPolicies` is false. */
  policiesReadyOverride?: boolean;
}

export interface GovernanceStageReadiness {
  completedStages: GovernanceStageCompletion;
  completedCount: number;
  totalCount: number;
  hasConnections: boolean;
  hasSnapshots: boolean;
  isReady: boolean;
}

/**
 * Shared React Query hook deriving 6-stage governance completion booleans from existing cached
 * workspace queries (`['connections', 'overview']`, `usePolicies`, and `usePipelines`) without
 * adding new backend endpoints or overwriting per-screen `['connections']` / snapshot caches.
 * Unloaded queries default to incomplete so no false checkmarks appear.
 */
export function useGovernanceStageReadiness(
  options: UseGovernanceStageReadinessOptions = {},
): GovernanceStageReadiness {
  const enabled = options.enabled ?? true;
  const fetchPolicies = options.fetchPolicies ?? true;
  const queryClient = useQueryClient();

  // Share the exact `['connections', 'overview']` cache key with `useConnectionsOverview`
  // without clobbering per-screen `['connections']` or `['connections', id, 'snapshots']` caches.
  const overviewQuery = useQuery({
    queryKey: ['connections', 'overview'],
    enabled,
    staleTime: CONNECTIONS_HYDRATION_STALE_TIME_MS,
    queryFn: ({ signal }) => apiCall('get', '/connections/overview', { signal }),
  });

  // Passively subscribe to cached `['connections']` updates without triggering a fetch.
  const cachedConnectionsQuery = useQuery<Connection[]>({
    queryKey: ['connections'],
    enabled: false,
    queryFn: ({ signal }) => apiCall('get', '/connections', { signal }),
  });

  const policiesQuery = usePolicies(enabled && fetchPolicies);
  const pipelinesQuery = usePipelines(enabled);

  const connections =
    cachedConnectionsQuery.data ?? overviewQuery.data?.map((entry) => entry.connection) ?? [];

  const hasConnections =
    enabled &&
    (options.hasConnectionsOverride !== undefined
      ? options.hasConnectionsOverride
      : connections.length > 0);

  const hasSnapshots =
    enabled &&
    (options.hasSnapshotsOverride !== undefined
      ? options.hasSnapshotsOverride
      : (overviewQuery.data?.some((entry) => entry.snapshots.length > 0) ?? false));

  const policies = policiesQuery.data ?? options.policiesOverride ?? [];
  const pipelines = pipelinesQuery.data ?? [];
  const hasPolicies = enabled && policies.length > 0;
  const hasApprovedPolicy =
    enabled && Boolean(options.hasApprovedPolicyOverride || hasAnyApprovedPolicy(policies));
  const hasPipelines = enabled && pipelines.length > 0;

  let hasReviewedInCache = false;
  if (enabled && hasSnapshots && !hasPolicies && !options.hasReviewedClassifications) {
    const cachedClassifications = queryClient.getQueriesData<ClassificationSuggestion[]>({
      queryKey: ['snapshots'],
    });
    hasReviewedInCache = cachedClassifications.some(
      ([key, data]) =>
        key[2] === 'classifications' &&
        Array.isArray(data) &&
        data.some((suggestion) => suggestion.status !== 'pending'),
    );
  }

  const hasReviewedClassifications = Boolean(
    options.hasReviewedClassifications || hasReviewedInCache,
  );

  const completedStages = useMemo(
    () =>
      computeGovernanceStageCompletion({
        hasConnections,
        hasSnapshots,
        hasReviewedClassifications,
        hasPolicies,
        hasApprovedPolicy,
        hasPipelines,
      }),
    [
      hasApprovedPolicy,
      hasConnections,
      hasPipelines,
      hasPolicies,
      hasReviewedClassifications,
      hasSnapshots,
    ],
  );

  const completedCount = GOVERNANCE_STAGES.filter((stage) => completedStages[stage.id]).length;
  const policiesReady = fetchPolicies
    ? policiesQuery.isSuccess
    : Boolean(options.policiesReadyOverride ?? true);
  const isReady = enabled && overviewQuery.isSuccess && policiesReady && pipelinesQuery.isSuccess;

  return {
    completedStages,
    completedCount,
    totalCount: GOVERNANCE_STAGES.length,
    hasConnections,
    hasSnapshots,
    isReady,
  };
}

/**
 * Resolves a stage click handler that routes through `onSelectScreen` (preserving snapshot
 * selection and dirty guards) or falls back to `onNavigate`.
 */
export function resolveStageSelectHandler(
  onSelectScreen?: (screen: ScreenId) => void,
  onNavigate?: (route: AppRoute) => void,
): ((stage: GovernanceStageId) => void) | undefined {
  if (onSelectScreen) {
    return (stage) => onSelectScreen(stage);
  }
  if (onNavigate) {
    return (stage) => onNavigate({ screen: stage, params: {} });
  }
  return undefined;
}
