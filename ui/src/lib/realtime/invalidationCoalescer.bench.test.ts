import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RealtimeEvent } from '../../api/types';
import { InvalidationCoalescer, resolveRealtimeInvalidations } from './invalidationCoalescer';

interface EndpointCounts {
  catalog: number;
  classifications: number;
  run: number;
  complianceReport: number;
  lineage: number;
  audit: number;
}

interface SimulatedTab {
  queryClient: QueryClient;
  coalescer: InvalidationCoalescer;
  unsubscribes: (() => void)[];
}

const SNAPSHOT_ID = '00000000-0000-4000-8004-000000000001';
const RUN_ID = '00000000-0000-4000-800c-000000000050';
const TAB_COUNT = 3;

function makeEvent(kind: RealtimeEvent['kind'], seq: number, resourceId: string): RealtimeEvent {
  return {
    id: `00000000-0000-4000-8fff-bench${String(seq).padStart(7, '0')}`,
    seq,
    occurred_at: '2026-12-13T00:00:00Z',
    kind,
    screen: kind.startsWith('run_') ? 'pipelines' : 'classifications',
    actor_id: '00000000-0000-4000-8001-000000000002',
    actor_username: 'alex.steward',
    actor_role: 'data_steward',
    resource_kind: kind.startsWith('run_') ? 'run' : 'classification',
    resource_id: resourceId,
    parent_id: null,
    summary: `bench event ${kind} #${seq}`,
    affected_user_ids: null,
    severity: 'info',
  };
}

function legacyApplyRealtimeEvent(queryClient: QueryClient, event: RealtimeEvent): void {
  switch (event.kind) {
    case 'catalog_doc_updated':
    case 'classification_reviewed':
      void queryClient.invalidateQueries({ queryKey: ['snapshots'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      break;
    case 'run_started':
    case 'run_updated':
    case 'run_committed':
    case 'run_aborted':
      void queryClient.invalidateQueries({ queryKey: ['runs', event.resource_id] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      break;
    default:
      break;
  }
}

function createTabs(
  mode: 'before' | 'after',
  counts: EndpointCounts,
): { tabs: SimulatedTab[]; stopPolling: () => void } {
  const tabs: SimulatedTab[] = [];
  let runActive = true;
  const pollTimers: ReturnType<typeof setInterval>[] = [];

  for (let t = 0; t < TAB_COUNT; t += 1) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 0 } },
    });
    const coalescer = new InvalidationCoalescer(queryClient);
    const unsubscribes: (() => void)[] = [];

    const subscribeQuery = (queryKey: readonly unknown[], bucket: keyof EndpointCounts) => {
      const observer = new QueryObserver(queryClient, {
        queryKey,
        queryFn: () => {
          counts[bucket] += 1;
          return Promise.resolve({ ok: true, count: counts[bucket] });
        },
      });
      unsubscribes.push(observer.subscribe(() => {}));
    };

    subscribeQuery(['snapshots', SNAPSHOT_ID, 'catalog'], 'catalog');
    subscribeQuery(['snapshots', SNAPSHOT_ID, 'classifications'], 'classifications');
    subscribeQuery(['runs', RUN_ID], 'run');
    subscribeQuery(['runs', RUN_ID, 'compliance-report'], 'complianceReport');
    subscribeQuery(['runs', RUN_ID, 'lineage'], 'lineage');
    subscribeQuery(['audit', { limit: 100, offset: 0 }], 'audit');

    if (mode === 'before') {
      // Legacy useRun polled every 2000 ms even when WS was connected.
      pollTimers.push(
        setInterval(() => {
          if (runActive) {
            void queryClient.refetchQueries({ queryKey: ['runs', RUN_ID], exact: true });
          }
        }, 2_000),
      );
    }

    tabs.push({ queryClient, coalescer, unsubscribes });
  }

  return {
    tabs,
    stopPolling: () => {
      runActive = false;
      for (const timer of pollTimers) {
        clearInterval(timer);
      }
    },
  };
}

function sumCounts(counts: EndpointCounts): number {
  return (
    counts.catalog +
    counts.classifications +
    counts.run +
    counts.complianceReport +
    counts.lineage +
    counts.audit
  );
}

async function runSimulation(mode: 'before' | 'after') {
  const counts: EndpointCounts = {
    catalog: 0,
    classifications: 0,
    run: 0,
    complianceReport: 0,
    lineage: 0,
    audit: 0,
  };
  const { tabs, stopPolling } = createTabs(mode, counts);

  // Let initial mounts settle, then zero out counters so we measure only event-driven refetches.
  await vi.advanceTimersByTimeAsync(10);
  counts.catalog = 0;
  counts.classifications = 0;
  counts.run = 0;
  counts.complianceReport = 0;
  counts.lineage = 0;
  counts.audit = 0;

  const dispatchToAllTabs = (event: RealtimeEvent) => {
    for (const tab of tabs) {
      if (mode === 'before') {
        legacyApplyRealtimeEvent(tab.queryClient, event);
      } else {
        tab.coalescer.schedule(resolveRealtimeInvalidations(event));
      }
    }
  };

  // Workload 1: 20 bulk classification reviews (15 ms apart across 3 open tabs).
  for (let i = 1; i <= 20; i += 1) {
    dispatchToAllTabs(makeEvent('classification_reviewed', i, `suggestion-${i}`));
    await vi.advanceTimersByTimeAsync(15);
  }
  await vi.advanceTimersByTimeAsync(2_000);

  const bulkCounts: EndpointCounts = { ...counts };
  counts.catalog = 0;
  counts.classifications = 0;
  counts.run = 0;
  counts.complianceReport = 0;
  counts.lineage = 0;
  counts.audit = 0;

  // Workload 2: 50-partition pipeline run (1 run_started + 100 run_updated + 1 run_committed).
  dispatchToAllTabs(makeEvent('run_started', 100, RUN_ID));
  await vi.advanceTimersByTimeAsync(30);
  for (let p = 1; p <= 100; p += 1) {
    dispatchToAllTabs(makeEvent('run_updated', 100 + p, RUN_ID));
    await vi.advanceTimersByTimeAsync(30);
  }

  const activeRunCounts: EndpointCounts = { ...counts };

  stopPolling();
  dispatchToAllTabs(makeEvent('run_committed', 201, RUN_ID));
  await vi.advanceTimersByTimeAsync(3_500);

  const runCounts: EndpointCounts = { ...counts };

  for (const tab of tabs) {
    tab.coalescer.clear();
    for (const unsub of tab.unsubscribes) {
      unsub();
    }
    tab.queryClient.clear();
  }

  return { bulkCounts, activeRunCounts, runCounts };
}

describe('Realtime invalidation coalescing benchmark (3 tabs: 20 bulk reviews + 50-partition run)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reduces total HTTP refetches by at least 80% and bounds per-tab endpoint refetches', async () => {
    vi.useFakeTimers();

    const before = await runSimulation('before');
    const after = await runSimulation('after');

    const beforeTotal = sumCounts(before.bulkCounts) + sumCounts(before.runCounts);
    const afterTotal = sumCounts(after.bulkCounts) + sumCounts(after.runCounts);
    const reductionPct = ((beforeTotal - afterTotal) / beforeTotal) * 100;

    // Success metric 1: <= 2 classifications and <= 1 audit per tab for 20-item bulk review.
    expect(after.bulkCounts.classifications).toBeLessThanOrEqual(2 * TAB_COUNT);
    expect(after.bulkCounts.audit).toBeLessThanOrEqual(1 * TAB_COUNT);

    // Success metric 2: zero compliance-report and zero lineage refetches while run is active.
    expect(after.activeRunCounts.complianceReport).toBe(0);
    expect(after.activeRunCounts.lineage).toBe(0);
    // And exactly 1 compliance-report + 1 lineage per tab once run_committed arrives.
    expect(after.runCounts.complianceReport).toBe(TAB_COUNT);
    expect(after.runCounts.lineage).toBe(TAB_COUNT);

    // Acceptance criterion 5: at least 80% reduction in total HTTP refetches across both workloads.
    expect(reductionPct).toBeGreaterThanOrEqual(80);
  });
});
