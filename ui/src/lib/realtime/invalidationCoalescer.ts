import type { InvalidateQueryFilters, QueryClient, QueryKey } from '@tanstack/react-query';
import {
  RESOURCE_INVALIDATION_REGISTRY,
  toInvalidateQueryFilter,
  type InvalidationDescriptor,
  type InvalidationLane,
  type ResourceInvalidationKey,
} from '../../api/invalidationRegistry';
import type { PolicyExport, RealtimeEvent } from '../../api/types';
import { createPrivacySummaryQueryPredicate } from '../privacySummary';
import {
  consumeClassificationReviewEcho,
  hasClassificationReviewEcho,
} from './classificationReviewEchoRegistry';

export type CoalesceLane = InvalidationLane;

const OPERATIONAL_TRAILING_MS = 200;
const OPERATIONAL_MAX_WAIT_MS = 500;
const AUDIT_TRAILING_MS = 1_500;
const AUDIT_MAX_WAIT_MS = 3_000;

export interface InvalidationTarget {
  readonly lane: CoalesceLane;
  readonly dedupeKey: string;
  readonly filter: InvalidateQueryFilters;
  readonly immediate?: boolean;
  readonly echoResourceId?: string;
}

export function serializeInvalidationKey(
  queryKey: QueryKey,
  exact = false,
  filterTag?: string,
): string {
  return filterTag !== undefined
    ? JSON.stringify([queryKey, exact, filterTag])
    : JSON.stringify([queryKey, exact]);
}

function opTarget(
  queryKey: QueryKey,
  options?: { exact?: boolean; immediate?: boolean },
): InvalidationTarget {
  const exact = options?.exact ?? false;
  const filter: InvalidateQueryFilters = exact ? { queryKey, exact: true } : { queryKey };
  return {
    lane: 'operational',
    dedupeKey: serializeInvalidationKey(queryKey, exact),
    filter,
    immediate: options?.immediate,
  };
}

function auditTarget(immediate = false): InvalidationTarget {
  const queryKey = ['audit'] as const;
  return {
    lane: 'audit',
    dedupeKey: serializeInvalidationKey(queryKey, false),
    filter: { queryKey },
    immediate,
  };
}

function registryTargets(
  key: ResourceInvalidationKey,
  isImmediate?: (descriptor: InvalidationDescriptor) => boolean,
): InvalidationTarget[] {
  return RESOURCE_INVALIDATION_REGISTRY[key].map((descriptor) => {
    const exact = descriptor.exact ?? false;
    const immediate = isImmediate ? isImmediate(descriptor) : undefined;
    return {
      lane: descriptor.lane,
      dedupeKey: serializeInvalidationKey(descriptor.queryKey, exact),
      filter: toInvalidateQueryFilter(descriptor),
      ...(immediate !== undefined ? { immediate } : {}),
    };
  });
}

function privacySummaryTarget(snapshotId?: string | null): InvalidationTarget {
  const normalizedSnapshotId = snapshotId && snapshotId.length > 0 ? snapshotId : null;
  const queryKey = ['policies'] as const;
  const filterTag = normalizedSnapshotId
    ? `privacy-summary:${normalizedSnapshotId}`
    : 'privacy-summary:all';
  return {
    lane: 'operational',
    dedupeKey: serializeInvalidationKey(queryKey, false, filterTag),
    filter: {
      queryKey,
      predicate: createPrivacySummaryQueryPredicate(normalizedSnapshotId),
    },
  };
}

/**
 * Pure event-to-invalidation resolver mapping a server-pushed {@link RealtimeEvent}
 * to narrowed React Query invalidation targets and coalesce lanes.
 */
export function resolveRealtimeInvalidations(event: RealtimeEvent): readonly InvalidationTarget[] {
  switch (event.kind) {
    case 'connection_created':
      return registryTargets('connection_created');
    case 'connection_deleted':
      return registryTargets('connection_deleted');
    case 'connection_updated':
      return registryTargets('connection_updated');
    case 'sink_created':
    case 'sink_updated':
    case 'sink_deleted':
      return registryTargets('sink_mutated');
    case 'discovery_job_updated': {
      const targets: InvalidationTarget[] = [];
      if (event.parent_id) {
        targets.push(opTarget(['connections', event.parent_id, 'discovery-jobs'], { exact: true }));
      }
      targets.push(opTarget(['connections', 'overview']), auditTarget());
      return targets;
    }
    case 'probe_job_updated':
      return [opTarget(['probe-jobs', event.resource_id], { exact: true, immediate: true })];
    case 'snapshot_discovered': {
      const targets: InvalidationTarget[] = [];
      if (event.parent_id) {
        targets.push(
          opTarget(['connections', event.parent_id, 'snapshots'], { exact: true }),
          opTarget(['connections', event.parent_id, 'discovery-jobs'], { exact: true }),
        );
      }
      if (event.resource_id) {
        targets.push(opTarget(['snapshots', event.resource_id]));
      }
      targets.push(
        opTarget(['connections', 'overview']),
        opTarget(['governance', 'readiness'], { exact: true }),
        opTarget(['schema-changes']),
        privacySummaryTarget(),
        auditTarget(),
      );
      return targets;
    }
    case 'schema_drift_detected':
    case 'schema_drift_breaking':
    case 'schema_drift_non_breaking':
      return [
        opTarget(['schema-changes']),
        opTarget(['snapshots']),
        opTarget(['connections'], { exact: true }),
        opTarget(['pipeline-timeline']),
        auditTarget(),
      ];
    case 'catalog_doc_updated':
      return [
        {
          lane: 'operational',
          dedupeKey: serializeInvalidationKey(['snapshots'], false, 'catalog-only'),
          filter: {
            queryKey: ['snapshots'],
            predicate: (query) =>
              query.queryKey.length === 3 &&
              query.queryKey[0] === 'snapshots' &&
              query.queryKey[2] === 'catalog',
          },
        },
        auditTarget(),
      ];
    case 'classification_reviewed': {
      const snapshotId = event.route_context?.snapshot_id;
      return [
        opTarget(snapshotId ? ['snapshots', snapshotId] : ['snapshots']),
        privacySummaryTarget(snapshotId),
        auditTarget(),
      ];
    }
    case 'classification_rule_pack_created':
    case 'classification_rule_pack_updated':
    case 'classification_rule_pack_deleted':
      return [opTarget(['classification-rules']), auditTarget()];
    case 'transform_preset_created':
    case 'transform_preset_updated':
    case 'transform_preset_deleted':
      return [
        opTarget(['transform-presets']),
        opTarget(['transform-presets', 'usage']),
        auditTarget(),
      ];
    case 'sample_unmasked':
      return [auditTarget()];
    case 'policy_created':
    case 'policy_updated':
    case 'policy_archived':
    case 'policy_restored':
      return registryTargets('policy_mutated');
    case 'policy_version_created':
    case 'policy_version_submitted':
    case 'policy_version_approved':
    case 'policy_version_rejected': {
      const targets: InvalidationTarget[] = [
        opTarget(['policies'], { exact: true }),
        opTarget(['policies', 'include-archived'], { exact: true }),
        opTarget(['approvals', 'queue']),
        opTarget(['transform-presets', 'usage']),
      ];
      if (event.parent_id) {
        const versionKey = ['policies', event.parent_id, 'versions'] as const;
        const isApproved = event.kind === 'policy_version_approved';
        targets.push({
          lane: 'operational',
          dedupeKey: serializeInvalidationKey(
            versionKey,
            false,
            isApproved
              ? `policy-version-approved:${event.resource_id}`
              : `policy-version:${event.resource_id}`,
          ),
          filter: {
            queryKey: versionKey,
            predicate: (query) => {
              const version = (query.state.data as PolicyExport | undefined)?.version;
              if (version?.id === event.resource_id) {
                return true;
              }
              return isApproved && version?.state === 'approved';
            },
          },
        });
        targets.push(opTarget(['policies', event.parent_id, 'versions-list']));
      }
      if (event.kind === 'policy_version_approved') {
        targets.push(opTarget(['schema-changes']));
      }
      targets.push(auditTarget());
      return targets;
    }
    case 'pipeline_created':
    case 'pipeline_updated':
    case 'pipeline_failure_warning':
    case 'pipeline_auto_disabled': {
      const immediate = event.kind === 'pipeline_auto_disabled';
      const timelineKey = event.resource_id
        ? (['pipeline-timeline', event.resource_id] as const)
        : (['pipeline-timeline'] as const);
      return [
        ...registryTargets(
          event.kind === 'pipeline_created' ? 'pipeline_created' : 'pipeline_updated',
          (descriptor) =>
            immediate &&
            descriptor.queryKey.length === 1 &&
            descriptor.queryKey[0] === 'pipeline-health-summary',
        ),
        ...(event.resource_kind === 'pipeline_tag' ? [opTarget(['pipeline-tags'])] : []),
        opTarget(timelineKey, { immediate }),
      ];
    }
    case 'pipeline_deleted':
      return registryTargets('pipeline_deleted');
    case 'run_started':
    case 'run_updated': {
      const syncSummaryKey = event.parent_id
        ? (['pipeline-sync-summary', event.parent_id] as const)
        : (['pipeline-sync-summary'] as const);
      const timelineKey = event.parent_id
        ? (['pipeline-timeline', event.parent_id] as const)
        : (['pipeline-timeline'] as const);
      return [
        opTarget(['runs', event.resource_id], { exact: true }),
        opTarget(['runs', event.resource_id, 'logs']),
        opTarget(['runs', 'list']),
        opTarget(syncSummaryKey),
        opTarget(['pipeline-health-summary']),
        opTarget(timelineKey),
        auditTarget(),
      ];
    }
    case 'run_committed':
    case 'run_failed':
    case 'run_aborted': {
      const syncSummaryKey = event.parent_id
        ? (['pipeline-sync-summary', event.parent_id] as const)
        : (['pipeline-sync-summary'] as const);
      const timelineKey = event.parent_id
        ? (['pipeline-timeline', event.parent_id] as const)
        : (['pipeline-timeline'] as const);
      return [
        opTarget(['runs', event.resource_id], { exact: false, immediate: true }),
        opTarget(['runs', 'list'], { immediate: true }),
        opTarget(syncSummaryKey, { immediate: true }),
        opTarget(['pipeline-health-summary'], { immediate: true }),
        opTarget(timelineKey, { immediate: true }),
        auditTarget(true),
      ];
    }
    case 'user_created':
    case 'user_updated':
    case 'user_deleted':
      return [
        opTarget(['users']),
        opTarget(['roles']),
        opTarget(['governance', 'readiness'], { exact: true }),
        auditTarget(),
      ];
    case 'user_password_reset':
      return [opTarget(['users']), opTarget(['roles']), auditTarget()];
    case 'user_sessions_revoked':
      return [
        opTarget(['users']),
        opTarget(['roles']),
        opTarget(['auth', 'sessions']),
        opTarget(['auth', 'tokens']),
        auditTarget(),
      ];
    case 'role_created':
      return [opTarget(['roles']), opTarget(['users']), auditTarget()];
    case 'role_updated':
    case 'role_deleted':
      return [
        opTarget(['roles']),
        opTarget(['groups']),
        opTarget(['users']),
        opTarget(['governance', 'readiness'], { exact: true }),
        auditTarget(),
      ];
    case 'group_created':
      return [opTarget(['groups']), opTarget(['roles']), opTarget(['users']), auditTarget()];
    case 'group_updated':
    case 'group_deleted':
      return [
        opTarget(['groups']),
        opTarget(['roles']),
        opTarget(['users']),
        opTarget(['governance', 'readiness'], { exact: true }),
        auditTarget(),
      ];
    case 'workspace_created':
    case 'workspace_updated':
    case 'workspace_membership_updated':
      return [opTarget(['workspaces']), auditTarget()];
    case 'key_created':
    case 'key_updated':
    case 'key_deleted':
    case 'key_rotated':
      return [opTarget(['keys']), opTarget(['connections', 'credential-keys']), auditTarget()];
    case 'pqc_keys_rotated':
      return [opTarget(['crypto', 'pqc-keys']), auditTarget()];
    case 'notification_channel_created':
    case 'notification_channel_updated':
    case 'notification_channel_deleted':
      return registryTargets('notification_channel_mutated');
    case 'notification_delivery_recorded':
      return [opTarget(['notifications', 'deliveries']), auditTarget()];
    case 'worker_fleet_updated':
      return [
        opTarget(['system', 'status'], { exact: true, immediate: true }),
        opTarget(['system', 'workers'], { exact: true, immediate: true }),
      ];
  }
}

interface PendingInvalidation {
  readonly filter: InvalidateQueryFilters;
  echoIds: Set<string> | null;
}

interface LaneState {
  readonly trailingMs: number;
  readonly maxWaitMs: number;
  readonly pending: Map<string, PendingInvalidation>;
  trailingTimer: ReturnType<typeof setTimeout> | null;
  maxWaitTimer: ReturnType<typeof setTimeout> | null;
}

export interface InvalidationCoalescerOptions {
  operationalTrailingMs?: number;
  operationalMaxWaitMs?: number;
  auditTrailingMs?: number;
  auditMaxWaitMs?: number;
}

/**
 * Per-tab trailing-edge + bounded max-wait coalescer for React Query cache invalidations.
 *
 * Deduplicates queued invalidation targets by serialized `(queryKey, exact, filterTag)` across
 * separate operational (short window) and audit (longer window) lanes, while allowing terminal
 * and security events to flush immediately.
 */
export class InvalidationCoalescer {
  private readonly queryClient: QueryClient;
  private readonly lanes: Record<CoalesceLane, LaneState>;
  private inFlightResync: Promise<void> | null = null;

  constructor(queryClient: QueryClient, options: InvalidationCoalescerOptions = {}) {
    this.queryClient = queryClient;
    this.lanes = {
      operational: {
        trailingMs: options.operationalTrailingMs ?? OPERATIONAL_TRAILING_MS,
        maxWaitMs: options.operationalMaxWaitMs ?? OPERATIONAL_MAX_WAIT_MS,
        pending: new Map(),
        trailingTimer: null,
        maxWaitTimer: null,
      },
      audit: {
        trailingMs: options.auditTrailingMs ?? AUDIT_TRAILING_MS,
        maxWaitMs: options.auditMaxWaitMs ?? AUDIT_MAX_WAIT_MS,
        pending: new Map(),
        trailingTimer: null,
        maxWaitTimer: null,
      },
    };
  }

  /** Schedule or immediately flush a list of resolved invalidation targets. */
  schedule(targets: readonly InvalidationTarget[]): void {
    const immediateTargets: InvalidationTarget[] = [];
    for (const target of targets) {
      if (target.immediate) {
        immediateTargets.push(target);
      } else {
        this.enqueue(target);
      }
    }
    if (immediateTargets.length > 0) {
      this.flushImmediate(immediateTargets);
    }
  }

  /** Enqueue a single target into its coalesce lane, resetting its trailing timer. */
  enqueue(target: InvalidationTarget): void {
    const lane = this.lanes[target.lane];
    const existing = lane.pending.get(target.dedupeKey);
    if (existing) {
      if (target.echoResourceId) {
        existing.echoIds?.add(target.echoResourceId);
      } else {
        existing.echoIds = null;
      }
    } else {
      lane.pending.set(target.dedupeKey, {
        filter: target.filter,
        echoIds: target.echoResourceId ? new Set([target.echoResourceId]) : null,
      });
    }

    if (lane.trailingTimer !== null) {
      clearTimeout(lane.trailingTimer);
    }
    lane.trailingTimer = setTimeout(() => {
      this.flushLane(target.lane);
    }, lane.trailingMs);

    if (lane.maxWaitTimer === null) {
      lane.maxWaitTimer = setTimeout(() => {
        this.flushLane(target.lane);
      }, lane.maxWaitMs);
    }
  }

  /**
   * Immediately invalidate the given targets and drop any pending queued entries they supersede
   * (including narrower `exact: true` entries for the same `queryKey`).
   */
  flushImmediate(targets: readonly InvalidationTarget[]): void {
    const deduped = new Map<string, InvalidationTarget>();
    for (const target of targets) {
      deduped.set(target.dedupeKey, target);
    }

    for (const target of deduped.values()) {
      const lane = this.lanes[target.lane];
      lane.pending.delete(target.dedupeKey);
      if (target.filter.queryKey && !target.filter.exact && !target.filter.predicate) {
        const prefix = target.filter.queryKey;
        lane.pending.delete(serializeInvalidationKey(prefix, true));
        for (const [pendingKey, pendingEntry] of lane.pending.entries()) {
          const candidate = pendingEntry.filter.queryKey;
          if (
            candidate &&
            candidate.length >= prefix.length &&
            prefix.every((segment, idx) => Object.is(candidate[idx], segment))
          ) {
            lane.pending.delete(pendingKey);
          }
        }
      }
      if (lane.pending.size === 0) {
        this.clearLaneTimers(lane);
      }
      void this.queryClient.invalidateQueries(target.filter);
    }
  }

  /**
   * Clear all pending queues/timers and immediately invalidate every active query on `resync`.
   *
   * Concurrent calls while a resync is already in flight coalesce onto the same promise so rapid
   * WebSocket flaps do not trigger overlapping refetch storms.
   */
  flushResync(): Promise<void> {
    this.clear();
    if (this.inFlightResync !== null) {
      return this.inFlightResync;
    }
    const resyncPromise = this.queryClient
      .invalidateQueries(undefined, { throwOnError: true })
      .finally(() => {
        if (this.inFlightResync === resyncPromise) {
          this.inFlightResync = null;
        }
      });
    this.inFlightResync = resyncPromise;
    return resyncPromise;
  }

  /** Cancel all pending timers and discard queued invalidations (unmount / sign-out / revocation). */
  clear(): void {
    this.clearLane(this.lanes.operational);
    this.clearLane(this.lanes.audit);
  }

  private flushLane(laneName: CoalesceLane): void {
    const lane = this.lanes[laneName];
    this.clearLaneTimers(lane);
    if (lane.pending.size === 0) return;

    const entries = [...lane.pending.values()];
    lane.pending.clear();
    const echoIdsToConsume = new Set<string>();
    for (const entry of entries) {
      if (
        entry.echoIds !== null &&
        entry.echoIds.size > 0 &&
        [...entry.echoIds].every((id) => hasClassificationReviewEcho(id))
      ) {
        for (const id of entry.echoIds) {
          echoIdsToConsume.add(id);
        }
        continue;
      }
      void this.queryClient.invalidateQueries(entry.filter);
    }
    for (const id of echoIdsToConsume) {
      consumeClassificationReviewEcho(id);
    }
  }

  private clearLane(lane: LaneState): void {
    this.clearLaneTimers(lane);
    lane.pending.clear();
  }

  private clearLaneTimers(lane: LaneState): void {
    if (lane.trailingTimer !== null) {
      clearTimeout(lane.trailingTimer);
      lane.trailingTimer = null;
    }
    if (lane.maxWaitTimer !== null) {
      clearTimeout(lane.maxWaitTimer);
      lane.maxWaitTimer = null;
    }
  }
}
