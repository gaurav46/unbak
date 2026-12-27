import { useMemo } from 'react';
import { type InfiniteData, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiCall } from '../api/client';
import { CONNECTIONS_HYDRATION_STALE_TIME_MS, usePipelines, usePolicies } from '../api/hooks';
import type { ClassificationListResponse, Connection, Policy } from '../api/types';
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
 * Pure computation of per-stage completion booleans for the 6-stage governance workflow bar.
 * Unloaded/empty workspace data defaults to all false.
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

function hasReviewedClassificationPage(
  page: ClassificationListResponse | null | undefined,
): boolean {
  if (!page || typeof page !== 'object') {
    return false;
  }
  if (page.has_reviewed === true) {
    return true;
  }
  return (
    Array.isArray(page.items) && page.items.some((suggestion) => suggestion.status !== 'pending')
  );
}

function hasReviewedClassificationCacheData(
  data: InfiniteData<ClassificationListResponse, number> | ClassificationListResponse | undefined,
): boolean {
  if (!data || typeof data !== 'object') {
    return false;
  }
  if ('pages' in data) {
    return (
      Array.isArray(data.pages) && data.pages.some((page) => hasReviewedClassificationPage(page))
    );
  }
  return hasReviewedClassificationPage(data);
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
  /** Optional live Approver presence when already known by the caller. */
  hasApproverOverride?: boolean;
}

export interface GovernanceStageReadiness {
  completedStages: GovernanceStageCompletion;
  completedCount: number;
  totalCount: number;
  hasConnections: boolean;
  hasSnapshots: boolean;
  /** `true` when at least one active user holds `policies:approve`, `false` when none exist, or `undefined` while loading / disabled. */
  hasApprover: boolean | undefined;
  isReady: boolean;
}

/**
 * Shared React Query hook deriving 6-stage governance completion booleans and Approver readiness
 * from `GET /api/governance/readiness` (`['governance', 'readiness']`), `usePolicies`, and
 * `usePipelines`, skipping the readiness request only when connection, snapshot, and Approver
 * overrides are all supplied by the caller. Unloaded queries default to incomplete so no false
 * checkmarks or false zero-Approver banners appear.
 */
export function useGovernanceStageReadiness(
  options: UseGovernanceStageReadinessOptions = {},
): GovernanceStageReadiness {
  const enabled = options.enabled ?? true;
  const queryClient = useQueryClient();

  const needsReadinessFetch =
    enabled &&
    (options.hasConnectionsOverride === undefined ||
      options.hasSnapshotsOverride === undefined ||
      options.hasApproverOverride === undefined);

  const readinessQuery = useQuery({
    queryKey: ['governance', 'readiness'],
    enabled: needsReadinessFetch,
    staleTime: CONNECTIONS_HYDRATION_STALE_TIME_MS,
    queryFn: ({ signal }) => apiCall('get', '/governance/readiness', { signal }),
  });

  // Passively subscribe to cached `['connections']` updates without triggering a fetch.
  const cachedConnectionsQuery = useQuery<Connection[]>({
    queryKey: ['connections'],
    enabled: false,
    queryFn: ({ signal }) => apiCall('get', '/connections', { signal }),
  });

  const policiesQuery = usePolicies(enabled);
  const pipelinesQuery = usePipelines(enabled);

  const hasConnections =
    enabled &&
    (options.hasConnectionsOverride !== undefined
      ? options.hasConnectionsOverride
      : cachedConnectionsQuery.data !== undefined
        ? cachedConnectionsQuery.data.length > 0
        : (readinessQuery.data?.has_connections ?? false));

  const hasSnapshots =
    enabled &&
    (options.hasSnapshotsOverride !== undefined
      ? options.hasSnapshotsOverride
      : (readinessQuery.data?.has_snapshots ?? false));

  const hasApprover: boolean | undefined = !enabled
    ? undefined
    : options.hasApproverOverride !== undefined
      ? options.hasApproverOverride
      : readinessQuery.data?.has_approver;

  const policies = policiesQuery.data ?? [];
  const pipelines = pipelinesQuery.data ?? [];
  const hasPolicies = enabled && policies.length > 0;
  const hasApprovedPolicy = enabled && hasAnyApprovedPolicy(policies);
  const hasPipelines = enabled && pipelines.length > 0;

  let hasReviewedInCache = false;
  if (enabled && hasSnapshots && !hasPolicies && !options.hasReviewedClassifications) {
    const cachedClassifications = queryClient.getQueriesData<
      InfiniteData<ClassificationListResponse, number> | ClassificationListResponse
    >({
      queryKey: ['snapshots'],
    });
    hasReviewedInCache = cachedClassifications.some(
      ([key, data]) => key[2] === 'classifications' && hasReviewedClassificationCacheData(data),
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
  const isReady =
    enabled &&
    (!needsReadinessFetch || readinessQuery.isSuccess) &&
    policiesQuery.isSuccess &&
    pipelinesQuery.isSuccess;

  return {
    completedStages,
    completedCount,
    totalCount: GOVERNANCE_STAGES.length,
    hasConnections,
    hasSnapshots,
    hasApprover,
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
