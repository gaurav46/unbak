import { type InfiniteData, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import type { ClassificationListResponse, ClassificationSuggestion } from '../api/types';
import { server } from '../mocks/server';
import { useGovernanceStageReadiness } from './governanceStages';

const SNAPSHOT_ID = '00000000-0000-4000-8000-000000000101';

function makeSuggestion(
  overrides: Partial<ClassificationSuggestion> = {},
): ClassificationSuggestion {
  return {
    id: '00000000-0000-4000-8000-000000000201',
    snapshot_id: SNAPSHOT_ID,
    column_id: '00000000-0000-4000-8000-000000000301',
    table_ref: 'public.synthetic_records',
    column_name: 'record_code',
    suggested_label: 'pii',
    score: 0.92,
    detector: 'synthetic_pattern',
    evidence_hash: 'sha256:synthetic',
    masked_samples: ['***'],
    status: 'pending',
    approved_classification: null,
    recommended_action: 'tokenize_or_fake',
    ...overrides,
  };
}

function makeClassificationPage(
  overrides: Partial<ClassificationListResponse> = {},
): ClassificationListResponse {
  const items = overrides.items ?? [];
  return {
    items,
    total: items.length,
    snapshot_total: items.length,
    limit: 50,
    offset: 0,
    has_more: false,
    has_reviewed: false,
    tables: ['public.synthetic_records'],
    ...overrides,
  };
}

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return { queryClient, wrapper };
}

function mockReadinessEndpoints(options?: {
  hasConnections?: boolean;
  hasSnapshots?: boolean;
  hasApprover?: boolean;
  hasPolicies?: boolean;
}) {
  const {
    hasConnections = true,
    hasSnapshots = true,
    hasApprover = true,
    hasPolicies = false,
  } = options ?? {};

  server.use(
    http.get(`${API_BASE}/governance/readiness`, () =>
      HttpResponse.json({
        has_connections: hasConnections,
        has_snapshots: hasSnapshots,
        has_approver: hasApprover,
      }),
    ),
    http.get(`${API_BASE}/policies`, () =>
      HttpResponse.json(
        hasPolicies
          ? [
              {
                id: '00000000-0000-4000-8000-000000000401',
                name: 'synthetic-policy',
                description: null,
                environment: 'dev',
                target_mode: 'clickhouse',
                latest_version: 1,
                latest_version_state: 'draft',
                latest_approved_version: null,
                created_at: '2026-11-01T00:00:00Z',
                updated_at: '2026-11-01T00:00:00Z',
              },
            ]
          : [],
      ),
    ),
    http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
  );
}

describe('useGovernanceStageReadiness', () => {
  it('marks classifications complete for InfiniteData cache with has_reviewed: true and empty filtered items', async () => {
    mockReadinessEndpoints();
    const { queryClient, wrapper } = createWrapper();

    const cachedData: InfiniteData<ClassificationListResponse, number> = {
      pages: [
        makeClassificationPage({
          items: [],
          total: 0,
          snapshot_total: 1,
          has_reviewed: true,
        }),
      ],
      pageParams: [0],
    };
    queryClient.setQueryData(
      ['snapshots', SNAPSHOT_ID, 'classifications', { status: 'pending' }],
      cachedData,
    );

    const { result } = renderHook(() => useGovernanceStageReadiness({ enabled: true }), {
      wrapper,
    });

    await waitFor(() => {
      expect(result.current.isReady).toBe(true);
    });

    expect(result.current.completedStages.connections).toBe(true);
    expect(result.current.completedStages.catalog).toBe(true);
    expect(result.current.completedStages.classifications).toBe(true);
    expect(result.current.completedStages.policies).toBe(false);
    expect(result.current.completedCount).toBe(3);
  });

  it('marks classifications complete for InfiniteData cache with reviewed items on a later page', async () => {
    mockReadinessEndpoints();
    const { queryClient, wrapper } = createWrapper();

    const cachedData: InfiniteData<ClassificationListResponse, number> = {
      pages: [
        makeClassificationPage({
          items: [makeSuggestion({ status: 'pending' })],
          total: 2,
          snapshot_total: 2,
          has_more: true,
          has_reviewed: false,
        }),
        makeClassificationPage({
          items: [
            makeSuggestion({
              id: '00000000-0000-4000-8000-000000000202',
              status: 'accepted',
            }),
          ],
          offset: 1,
          total: 2,
          snapshot_total: 2,
          has_more: false,
          has_reviewed: false,
        }),
      ],
      pageParams: [0, 1],
    };
    queryClient.setQueryData(['snapshots', SNAPSHOT_ID, 'classifications', {}], cachedData);

    const { result } = renderHook(() => useGovernanceStageReadiness({ enabled: true }), {
      wrapper,
    });

    await waitFor(() => {
      expect(result.current.isReady).toBe(true);
    });

    expect(result.current.completedStages.classifications).toBe(true);
    expect(result.current.completedCount).toBe(3);
  });

  it('keeps classifications incomplete when InfiniteData cache has only pending items and has_reviewed: false', async () => {
    mockReadinessEndpoints();
    const { queryClient, wrapper } = createWrapper();

    const cachedData: InfiniteData<ClassificationListResponse, number> = {
      pages: [
        makeClassificationPage({
          items: [makeSuggestion({ status: 'pending' })],
          has_reviewed: false,
        }),
      ],
      pageParams: [0],
    };
    queryClient.setQueryData(['snapshots', SNAPSHOT_ID, 'classifications', {}], cachedData);

    const { result } = renderHook(() => useGovernanceStageReadiness({ enabled: true }), {
      wrapper,
    });

    await waitFor(() => {
      expect(result.current.isReady).toBe(true);
    });

    expect(result.current.completedStages.classifications).toBe(false);
    expect(result.current.completedCount).toBe(2);
  });

  it('marks classifications complete for single-page ClassificationListResponse cache entries', async () => {
    mockReadinessEndpoints();
    const { queryClient, wrapper } = createWrapper();

    queryClient.setQueryData(
      ['snapshots', SNAPSHOT_ID, 'classifications', {}],
      makeClassificationPage({
        items: [makeSuggestion({ status: 'overridden' })],
        has_reviewed: false,
      }),
    );

    const { result } = renderHook(() => useGovernanceStageReadiness({ enabled: true }), {
      wrapper,
    });

    await waitFor(() => {
      expect(result.current.isReady).toBe(true);
    });

    expect(result.current.completedStages.classifications).toBe(true);
    expect(result.current.completedCount).toBe(3);
  });

  it('safely evaluates unloaded, empty, or malformed classification cache entries to false', async () => {
    mockReadinessEndpoints();
    const { queryClient, wrapper } = createWrapper();

    queryClient.setQueryData(['snapshots', SNAPSHOT_ID, 'classifications', { a: 1 }], undefined);
    queryClient.setQueryData(['snapshots', SNAPSHOT_ID, 'classifications', { a: 2 }], null);
    queryClient.setQueryData(['snapshots', SNAPSHOT_ID, 'classifications', { a: 3 }], {
      pages: [],
      pageParams: [],
    });
    queryClient.setQueryData(['snapshots', SNAPSHOT_ID, 'classifications', { a: 4 }], {
      pages: [null, undefined],
      pageParams: [0, 1],
    });
    queryClient.setQueryData(['snapshots', SNAPSHOT_ID, 'catalog'], {
      has_reviewed: true,
    });

    const { result } = renderHook(() => useGovernanceStageReadiness({ enabled: true }), {
      wrapper,
    });

    await waitFor(() => {
      expect(result.current.isReady).toBe(true);
    });

    expect(result.current.completedStages.classifications).toBe(false);
    expect(result.current.completedCount).toBe(2);
  });

  it('preserves existing behavior when enabled is false, hasSnapshots is false, or hasPolicies is true', async () => {
    mockReadinessEndpoints({ hasSnapshots: false, hasPolicies: false });
    const { queryClient, wrapper } = createWrapper();

    queryClient.setQueryData(['snapshots', SNAPSHOT_ID, 'classifications', {}], {
      pages: [makeClassificationPage({ has_reviewed: true })],
      pageParams: [0],
    });

    const { result: disabledResult } = renderHook(
      () => useGovernanceStageReadiness({ enabled: false }),
      { wrapper },
    );
    expect(disabledResult.current.completedStages.classifications).toBe(false);
    expect(disabledResult.current.completedCount).toBe(0);

    const { result: noSnapshotsResult } = renderHook(
      () => useGovernanceStageReadiness({ enabled: true }),
      { wrapper },
    );
    await waitFor(() => {
      expect(noSnapshotsResult.current.isReady).toBe(true);
    });
    expect(noSnapshotsResult.current.completedStages.classifications).toBe(false);

    mockReadinessEndpoints({ hasSnapshots: true, hasPolicies: true });
    const { wrapper: policiesWrapper } = createWrapper();
    const { result: withPoliciesResult } = renderHook(
      () => useGovernanceStageReadiness({ enabled: true }),
      { wrapper: policiesWrapper },
    );
    await waitFor(() => {
      expect(withPoliciesResult.current.isReady).toBe(true);
    });
    expect(withPoliciesResult.current.completedStages.classifications).toBe(true);
    expect(withPoliciesResult.current.completedStages.policies).toBe(true);
  });
});
