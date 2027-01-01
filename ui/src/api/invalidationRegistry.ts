import type { InvalidateQueryFilters, QueryClient, QueryKey } from '@tanstack/react-query';

export type InvalidationLane = 'operational' | 'audit';

export interface InvalidationDescriptor {
  readonly queryKey: QueryKey;
  readonly exact?: boolean;
  readonly lane: InvalidationLane;
}

function op(queryKey: QueryKey, exact = false): InvalidationDescriptor {
  return exact ? { queryKey, exact: true, lane: 'operational' } : { queryKey, lane: 'operational' };
}

const AUDIT_DESCRIPTOR: InvalidationDescriptor = {
  queryKey: ['audit'],
  lane: 'audit',
};

const POLICY_LISTS_AND_QUEUE: readonly InvalidationDescriptor[] = [
  op(['policies'], true),
  op(['policies', 'include-archived'], true),
  op(['approvals', 'queue']),
];

/**
 * Shared cross-screen cache invalidation registry consumed by both local React Query mutation
 * hooks (`ui/src/api/hooks.ts`) and realtime event handlers (`ui/src/lib/realtime/invalidationCoalescer.ts`).
 *
 * Keeping coupled dependencies in one registry ensures operators immediately see updated secret
 * locks (`['keys']`), audit entries (`['audit']`), governance readiness (`['governance', 'readiness']`),
 * and downstream lists after any resource edit or server-pushed event.
 */
export const RESOURCE_INVALIDATION_REGISTRY = {
  connection_created: [
    op(['connections'], true),
    op(['connections', 'overview']),
    op(['workspaces']),
    op(['governance', 'readiness'], true),
    op(['keys']),
    AUDIT_DESCRIPTOR,
  ],
  connection_updated: [
    op(['connections'], true),
    op(['connections', 'overview']),
    op(['keys']),
    AUDIT_DESCRIPTOR,
  ],
  connection_deleted: [
    op(['connections'], true),
    op(['connections', 'overview']),
    op(['workspaces']),
    op(['governance', 'readiness'], true),
    op(['keys']),
    op(['snapshots']),
    ...POLICY_LISTS_AND_QUEUE,
    op(['pipelines']),
    AUDIT_DESCRIPTOR,
  ],
  sink_mutated: [
    op(['sinks']),
    op(['keys']),
    op(['governance', 'readiness'], true),
    AUDIT_DESCRIPTOR,
  ],
  notification_channel_mutated: [
    op(['notifications', 'channels']),
    op(['notifications', 'deliveries']),
    op(['keys']),
    AUDIT_DESCRIPTOR,
  ],
  policy_mutated: [
    ...POLICY_LISTS_AND_QUEUE,
    op(['policy-inheritance']),
    op(['pipelines']),
    op(['governance', 'readiness'], true),
    op(['transform-presets', 'usage']),
    AUDIT_DESCRIPTOR,
  ],
  pipeline_created: [
    op(['pipelines']),
    op(['pipeline-health-summary']),
    op(['connections'], true),
    op(['connections', 'overview']),
    op(['sinks']),
    op(['workspaces']),
    op(['governance', 'readiness'], true),
    AUDIT_DESCRIPTOR,
  ],
  pipeline_updated: [
    op(['pipelines']),
    op(['pipeline-health-summary']),
    op(['connections'], true),
    op(['connections', 'overview']),
    op(['sinks']),
    op(['governance', 'readiness'], true),
    AUDIT_DESCRIPTOR,
  ],
  pipeline_schedule_updated: [
    op(['pipelines']),
    op(['pipeline-health-summary']),
    op(['governance', 'readiness'], true),
    AUDIT_DESCRIPTOR,
  ],
  pipeline_deleted: [
    op(['pipelines']),
    op(['pipeline-health-summary']),
    op(['notifications', 'channels']),
    op(['connections'], true),
    op(['connections', 'overview']),
    op(['sinks']),
    op(['workspaces']),
    op(['runs', 'list']),
    op(['pipeline-timeline']),
    op(['governance', 'readiness'], true),
    AUDIT_DESCRIPTOR,
  ],
  sample_dataset: [
    op(['connections']),
    op(['sinks']),
    op(['snapshots']),
    ...POLICY_LISTS_AND_QUEUE,
    op(['pipelines']),
    op(['workspaces']),
    op(['governance', 'readiness'], true),
    AUDIT_DESCRIPTOR,
  ],
} as const satisfies Record<string, readonly InvalidationDescriptor[]>;

export type ResourceInvalidationKey = keyof typeof RESOURCE_INVALIDATION_REGISTRY;

export function toInvalidateQueryFilter(
  descriptor: InvalidationDescriptor,
): InvalidateQueryFilters {
  return descriptor.exact
    ? { queryKey: descriptor.queryKey, exact: true }
    : { queryKey: descriptor.queryKey };
}

export function invalidatePolicyListsAndQueue(queryClient: QueryClient): Promise<void[]> {
  return Promise.all(
    POLICY_LISTS_AND_QUEUE.map((descriptor) =>
      queryClient.invalidateQueries(toInvalidateQueryFilter(descriptor)),
    ),
  );
}

export function invalidateResourceDependencies(
  queryClient: QueryClient,
  key: ResourceInvalidationKey,
  extraFilters: readonly InvalidateQueryFilters[] = [],
): Promise<void[]> {
  const filters: InvalidateQueryFilters[] = [
    ...RESOURCE_INVALIDATION_REGISTRY[key].map(toInvalidateQueryFilter),
    ...extraFilters,
  ];
  return Promise.all(filters.map((filter) => queryClient.invalidateQueries(filter)));
}
