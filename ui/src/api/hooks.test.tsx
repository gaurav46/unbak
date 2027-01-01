import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RealtimeConnectionContext } from '../context/RealtimeContext';
import {
  clearClassificationReviewEchoRegistry,
  hasClassificationReviewEcho,
} from '../lib/realtime/classificationReviewEchoRegistry';
import { PIPELINE_CLINICAL, POLICY_CLINICAL } from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { API_BASE, apiCall, setBearerToken } from './client';
import {
  RESOURCE_INVALIDATION_REGISTRY,
  toInvalidateQueryFilter,
  type ResourceInvalidationKey,
} from './invalidationRegistry';
import {
  CONNECTIONS_HYDRATION_STALE_TIME_MS,
  DEFAULT_PROBE_POLL_INTERVAL_MS,
  DEFAULT_PROBE_POLL_TIMEOUT_MS,
  PRIVACY_SUMMARY_GC_TIME_MS,
  REVIEW_CONCURRENCY_LIMIT,
  SCHEMA_CHANGE_RESOLVE_CONCURRENCY_LIMIT,
  SEARCH_QUERY_GC_TIME_MS,
  setProbePollIntervalMs,
  setProbePollTimeoutMs,
  setRunPollIntervalMs,
  useAbortRun,
  useApplySchemaChangesToDraft,
  useArchivePolicy,
  useAuditLog,
  useBulkResolveSchemaChanges,
  useBulkUpdatePipelineSchedule,
  useCancelDiscovery,
  useCatalog,
  useClassifications,
  useClearPipeline,
  useClonePipeline,
  useClonePolicy,
  useConnectionsOverview,
  useCreateConnection,
  useCreateKey,
  useCreateNotificationChannel,
  useCreatePipeline,
  useCreatePolicy,
  useCreatePolicyVersion,
  useCreateSink,
  useDeleteConnection,
  useDeleteKey,
  useDeleteNotificationChannel,
  useDeletePipeline,
  useDeleteSampleDataset,
  useDeleteSink,
  useDiscoveryJobs,
  useImportPipeline,
  usePipelines,
  usePipelineSyncSummary,
  usePipelineTimeline,
  usePolicyDecision,
  usePolicyPrivacySummary,
  usePolicySubsetEstimate,
  usePolicyVersion,
  usePolicyVersionSummaries,
  useProbeJob,
  usePropagateTransformPreset,
  useRestorePolicy,
  useRetryFailedPartitions,
  useReviewClassifications,
  useRotateKey,
  useRun,
  useRunLogs,
  useSchemaChangesSummary,
  useSeedSampleDataset,
  useSiblingPolicyTables,
  useStartRun,
  useSubmitPolicyVersion,
  useTestNotificationChannelDraft,
  useTestWorkspaceSmtpSettings,
  useTriggerDiscovery,
  useUpdateConnection,
  useUpdateKey,
  useUpdateNotificationChannel,
  useUpdatePipeline,
  useUpdatePipelineSchedule,
  useUpdatePolicy,
  useUpdateSink,
} from './hooks';
import * as privacySummaryLib from '../lib/privacySummary';
import type {
  CatalogResponse,
  ClassificationListResponse,
  Pipeline,
  PolicyExport,
  PolicyPrivacySummaryRequest,
  PolicyPrivacySummaryResponse,
  PolicyVersionState,
} from './types';

function ActiveRunProbe({ runId }: { runId: string }) {
  const { data } = useRun(runId);
  return <div data-testid="run-status">{data?.status ?? 'loading'}</div>;
}

function ActiveDiscoveryJobsProbe({ connectionId }: { connectionId: string }) {
  const { data } = useDiscoveryJobs(connectionId);
  return <div data-testid="discovery-status">{data?.[0]?.status ?? 'loading'}</div>;
}

describe('useRun polling behavior with WebSocket connection state', () => {
  beforeEach(() => {
    setRunPollIntervalMs(200);
  });

  afterEach(() => {
    vi.useRealTimers();
    setRunPollIntervalMs(2000);
  });

  it('pauses active-run polling while connected and resumes polling on reconnecting/disconnected', async () => {
    vi.useFakeTimers();
    const runId = '00000000-0000-4000-800c-000000000555';
    let getRunCount = 0;

    server.use(
      http.get(`${API_BASE}/runs/${runId}`, () => {
        getRunCount += 1;
        return HttpResponse.json({
          id: runId,
          pipeline_id: PIPELINE_CLINICAL,
          policy_version_id: '00000000-0000-4000-8009-000000000002',
          snapshot_id: null,
          status: 'running',
          read_mode: 'selective',
          partitions: [],
          rows_in: 1000,
          rows_out: 950,
          bytes_written: 65_536,
          key_versions: {},
          triggered_by: '00000000-0000-4000-8001-000000000005',
          started_at: '2026-12-13T00:00:00Z',
          finished_at: null,
          commit_id: null,
          stage_id: 'stage-555',
        });
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { rerender, unmount } = render(
      <QueryClientProvider client={queryClient}>
        <RealtimeConnectionContext
          value={{ connectionState: 'connected', transportKind: 'direct-ws' }}
        >
          <ActiveRunProbe runId={runId} />
        </RealtimeConnectionContext>
      </QueryClientProvider>,
    );

    // Flush the initial GET /runs/{id} fetch.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.getByTestId('run-status')).toHaveTextContent('running');
    expect(getRunCount).toBe(1);

    // While connected, advancing several poll intervals must trigger ZERO polling requests.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(getRunCount).toBe(1);

    // Transition to 'reconnecting' -> polling resumes within one runPollIntervalMs (200 ms).
    rerender(
      <QueryClientProvider client={queryClient}>
        <RealtimeConnectionContext
          value={{ connectionState: 'reconnecting', transportKind: 'direct-ws' }}
        >
          <ActiveRunProbe runId={runId} />
        </RealtimeConnectionContext>
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(220);
    });
    expect(getRunCount).toBeGreaterThanOrEqual(2);

    // Transition to 'disconnected' -> polling continues.
    const countBeforeDisconnect = getRunCount;
    rerender(
      <QueryClientProvider client={queryClient}>
        <RealtimeConnectionContext
          value={{ connectionState: 'disconnected', transportKind: 'direct-ws' }}
        >
          <ActiveRunProbe runId={runId} />
        </RealtimeConnectionContext>
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(220);
    });
    expect(getRunCount).toBeGreaterThan(countBeforeDisconnect);

    // Reconnect -> polling pauses again immediately.
    const countAtReconnect = getRunCount;
    rerender(
      <QueryClientProvider client={queryClient}>
        <RealtimeConnectionContext
          value={{ connectionState: 'connected', transportKind: 'direct-ws' }}
        >
          <ActiveRunProbe runId={runId} />
        </RealtimeConnectionContext>
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(getRunCount).toBe(countAtReconnect);

    unmount();
  });
});

describe('useSchemaChangesSummary', () => {
  it('fetches global and connection-filtered counts and refreshes on schema-changes prefix invalidation', async () => {
    const requestedUrls: string[] = [];
    let currentUnresolved = 5;
    let currentBreaking = 2;

    server.use(
      http.get(`${API_BASE}/schema-changes/summary`, ({ request }) => {
        requestedUrls.push(request.url);
        const url = new URL(request.url);
        const connId = url.searchParams.get('connection_id');
        if (connId === 'conn-scoped') {
          return HttpResponse.json({
            unresolved_count: 2,
            unresolved_breaking_count: 1,
          });
        }
        return HttpResponse.json({
          unresolved_count: currentUnresolved,
          unresolved_breaking_count: currentBreaking,
        });
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result: globalHook } = renderHook(() => useSchemaChangesSummary(), { wrapper });
    await waitFor(() => expect(globalHook.current.isSuccess).toBe(true));
    expect(globalHook.current.data).toEqual({
      unresolved_count: 5,
      unresolved_breaking_count: 2,
    });

    const { result: scopedHook } = renderHook(
      () => useSchemaChangesSummary({ connection_id: 'conn-scoped' }),
      { wrapper },
    );
    await waitFor(() => expect(scopedHook.current.isSuccess).toBe(true));
    expect(scopedHook.current.data).toEqual({
      unresolved_count: 2,
      unresolved_breaking_count: 1,
    });
    expect(requestedUrls.some((u) => u.includes('connection_id=conn-scoped'))).toBe(true);

    // Invalidate ['schema-changes'] prefix (used by resolve mutations and realtime coalescer).
    currentUnresolved = 4;
    currentBreaking = 1;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['schema-changes'] });
    });
    await waitFor(() =>
      expect(globalHook.current.data).toEqual({
        unresolved_count: 4,
        unresolved_breaking_count: 1,
      }),
    );
  });
});

describe('useBulkResolveSchemaChanges', () => {
  it('bounds concurrent resolve requests, preserves input-order outcomes, and invalidates schema-changes and audit once', async () => {
    let activeRequests = 0;
    let maxConcurrent = 0;

    server.use(
      http.post(`${API_BASE}/schema-changes/:id/resolve`, async ({ params }) => {
        const id = String(params.id);
        activeRequests += 1;
        maxConcurrent = Math.max(maxConcurrent, activeRequests);
        // Stagger response times so out-of-order completion exercises deterministic ordering.
        const index = Number(id.replace('chg-', ''));
        await new Promise((resolve) => setTimeout(resolve, (12 - index) * 8));
        activeRequests -= 1;

        if (id === 'chg-2' || id === 'chg-9') {
          return HttpResponse.json(
            { error: { code: 'conflict', message: `failed ${id}` } },
            { status: 409 },
          );
        }
        return HttpResponse.json({
          id,
          status: 'resolved',
        });
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => useBulkResolveSchemaChanges(), { wrapper });
    const ids = Array.from({ length: 12 }, (_, idx) => `chg-${idx}`);

    const outcome = await result.current.mutateAsync({
      ids,
      body: { status: 'resolved', note: 'Bulk triaged' },
    });

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(maxConcurrent).toBeGreaterThan(1);
    expect(maxConcurrent).toBeLessThanOrEqual(SCHEMA_CHANGE_RESOLVE_CONCURRENCY_LIMIT);
    expect(outcome.succeededIds).toEqual([
      'chg-0',
      'chg-1',
      'chg-3',
      'chg-4',
      'chg-5',
      'chg-6',
      'chg-7',
      'chg-8',
      'chg-10',
      'chg-11',
    ]);
    expect(outcome.failures.map((f) => f.id)).toEqual(['chg-2', 'chg-9']);
    expect(invalidateSpy).toHaveBeenCalledTimes(2);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['schema-changes'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['audit'] });
  });

  it('spawns only ids.length workers for small batches and still invalidates once when all requests fail', async () => {
    let activeRequests = 0;
    let maxConcurrent = 0;

    server.use(
      http.post(`${API_BASE}/schema-changes/:id/resolve`, async ({ params }) => {
        const id = String(params.id);
        activeRequests += 1;
        maxConcurrent = Math.max(maxConcurrent, activeRequests);
        await new Promise((resolve) => setTimeout(resolve, 15));
        activeRequests -= 1;
        return HttpResponse.json(
          { error: { code: 'conflict', message: `conflict ${id}` } },
          { status: 409 },
        );
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => useBulkResolveSchemaChanges(), { wrapper });
    const outcome = await result.current.mutateAsync({
      ids: ['chg-a', 'chg-b'],
      body: { status: 'acknowledged', note: null },
    });

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(maxConcurrent).toBeLessThanOrEqual(2);
    expect(outcome.succeededIds).toEqual([]);
    expect(outcome.failures.map((f) => f.id)).toEqual(['chg-a', 'chg-b']);
    expect(invalidateSpy).toHaveBeenCalledTimes(2);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['schema-changes'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['audit'] });
  });
});

describe('useReviewClassifications', () => {
  afterEach(() => {
    clearClassificationReviewEchoRegistry();
  });

  it('bounds concurrent review requests and reports per-item failures in input order', async () => {
    let activeRequests = 0;
    let maxConcurrent = 0;

    server.use(
      http.post(`${API_BASE}/classifications/:id/review`, async ({ params }) => {
        const id = String(params.id);
        activeRequests += 1;
        maxConcurrent = Math.max(maxConcurrent, activeRequests);
        // Stagger response times so out-of-order completion exercises deterministic failure ordering.
        const index = Number(id.replace('sug-', ''));
        await new Promise((resolve) => setTimeout(resolve, (10 - index) * 8));
        activeRequests -= 1;

        if (id === 'sug-2' || id === 'sug-7') {
          return HttpResponse.json(
            { error: { code: 'conflict', message: `failed ${id}` } },
            { status: 409 },
          );
        }
        return HttpResponse.json({
          id: `cls-${id}`,
          column_id: `col-${id}`,
          suggestion_id: id,
          label: 'phi.direct',
          rationale: null,
          reviewed_by: 'user-1',
          version: 1,
          created_at: '2026-12-06T00:00:00Z',
        });
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => useReviewClassifications('snap-1'), { wrapper });
    const reviews = Array.from({ length: 10 }, (_, idx) => ({
      suggestionId: `sug-${idx}`,
      body: { decision: 'accept' as const },
    }));

    const outcome = await result.current.mutateAsync(reviews);

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(maxConcurrent).toBeGreaterThan(1);
    expect(maxConcurrent).toBeLessThanOrEqual(REVIEW_CONCURRENCY_LIMIT);
    expect(outcome.reviewed).toBe(8);
    expect(outcome.failures.map((f) => f.suggestionId)).toEqual(['sug-2', 'sug-7']);
  });

  it('patches cached catalog labels and classification pages in place for accept/override/reject, triggers zero catalog or classification refetches, and records echo IDs', async () => {
    const snapshotId = '00000000-0000-4000-8004-000000000301';
    const otherSnapshotId = '00000000-0000-4000-8004-000000000302';
    let catalogFetchCount = 0;
    let classificationsFetchCount = 0;

    const initialCatalog: CatalogResponse = {
      snapshot: {
        id: snapshotId,
        connection_id: '00000000-0000-4000-8002-000000000001',
        snapshot_key: 'snap-301.bak',
        discovered_at: '2026-12-14T00:00:00Z',
        database_name: 'clinical',
        backup_lsn: null,
        content_hash: null,
      },
      tables: [
        {
          id: 'tbl-1',
          schema_name: 'dbo',
          table_name: 'patients',
          description: null,
          estimated_rows: 100,
          estimated_bytes: 4096,
          primary_key: ['patient_id'],
          foreign_keys: [],
          columns: [
            {
              id: 'col-ssn',
              name: 'ssn',
              ordinal: 1,
              native_type: 'varchar(11)',
              logical_type: 'string',
              nullable: false,
              is_primary_key: false,
              classification_label: null,
              description: null,
              unsupported_reason: null,
            },
            {
              id: 'col-zip',
              name: 'zip_code',
              ordinal: 2,
              native_type: 'varchar(10)',
              logical_type: 'string',
              nullable: true,
              is_primary_key: false,
              classification_label: 'pii',
              description: null,
              unsupported_reason: null,
            },
            {
              id: 'col-note',
              name: 'note',
              ordinal: 3,
              native_type: 'nvarchar(max)',
              logical_type: 'string',
              nullable: true,
              is_primary_key: false,
              classification_label: 'public',
              description: null,
              unsupported_reason: null,
            },
          ],
        },
        {
          id: 'tbl-untouched',
          schema_name: 'dbo',
          table_name: 'lookup_codes',
          description: null,
          estimated_rows: 10,
          estimated_bytes: 512,
          primary_key: ['code'],
          foreign_keys: [],
          columns: [
            {
              id: 'col-code',
              name: 'code',
              ordinal: 1,
              native_type: 'varchar(16)',
              logical_type: 'string',
              nullable: false,
              is_primary_key: true,
              classification_label: 'public',
              description: null,
              unsupported_reason: null,
            },
          ],
        },
      ],
    };

    const initialClassificationsPage: ClassificationListResponse = {
      items: [
        {
          id: 'sug-accept',
          snapshot_id: snapshotId,
          column_id: 'col-ssn',
          table_ref: 'dbo.patients',
          column_name: 'ssn',
          suggested_label: 'phi.direct',
          score: 0.98,
          detector: 'ssn_regex',
          match_rate: 0.99,
          masked_samples: ['***-**-6789'],
          evidence_hash: 'ev-accept',
          status: 'pending',
          recommended_action: 'tokenize_or_fake',
          approved_classification: null,
        },
        {
          id: 'sug-override',
          snapshot_id: snapshotId,
          column_id: 'col-zip',
          table_ref: 'dbo.patients',
          column_name: 'zip_code',
          suggested_label: 'pii',
          score: 0.86,
          detector: 'zip_regex',
          match_rate: 0.95,
          masked_samples: ['902**'],
          evidence_hash: 'ev-override',
          status: 'pending',
          recommended_action: 'tokenize_or_fake',
          approved_classification: null,
        },
        {
          id: 'sug-reject',
          snapshot_id: snapshotId,
          column_id: 'col-note',
          table_ref: 'dbo.patients',
          column_name: 'note',
          suggested_label: 'secret',
          score: 0.72,
          detector: 'token_regex',
          match_rate: 0.5,
          masked_samples: ['abc***'],
          evidence_hash: 'ev-reject',
          status: 'pending',
          recommended_action: 'drop',
          approved_classification: null,
        },
      ],
      total: 3,
      snapshot_total: 3,
      has_reviewed: false,
      tables: ['dbo.patients'],
      limit: 100,
      offset: 0,
      has_more: false,
    };

    server.use(
      http.get(`${API_BASE}/snapshots/${snapshotId}/catalog`, () => {
        catalogFetchCount += 1;
        return HttpResponse.json(initialCatalog);
      }),
      http.get(`${API_BASE}/snapshots/${snapshotId}/classifications`, () => {
        classificationsFetchCount += 1;
        return HttpResponse.json(initialClassificationsPage);
      }),
      http.post(`${API_BASE}/classifications/:id/review`, async ({ params, request }) => {
        const suggestionId = String(params.id);
        const body = (await request.json()) as { decision: string; label?: string };
        const columnBySuggestion: Record<string, string> = {
          'sug-accept': 'col-ssn',
          'sug-override': 'col-zip',
          'sug-reject': 'col-note',
        };
        const label =
          body.decision === 'override'
            ? (body.label ?? 'phi.quasi')
            : body.decision === 'accept'
              ? 'phi.direct'
              : 'secret';
        return HttpResponse.json({
          id: `cls-${suggestionId}`,
          column_id: columnBySuggestion[suggestionId] ?? 'col-unknown',
          suggestion_id: suggestionId,
          label,
          rationale: null,
          reviewed_by: 'user-1',
          version: 1,
          created_at: '2026-12-14T00:00:00Z',
        });
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    // Seed a status-filtered classifications cache entry to verify mismatched items are removed in place.
    queryClient.setQueryData(['snapshots', snapshotId, 'classifications', { status: 'pending' }], {
      pages: [initialClassificationsPage],
      pageParams: [0],
    });
    queryClient.setQueryData(['snapshots', otherSnapshotId, 'catalog'], { tables: [] });
    queryClient.setQueryData(['snapshots', otherSnapshotId, 'classifications', {}], {
      pages: [{ ...initialClassificationsPage, items: [], total: 0, snapshot_total: 0 }],
      pageParams: [0],
    });

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    // Mount active catalog and classifications observers so any invalidation would trigger a refetch.
    const { result: catalogResult } = renderHook(() => useCatalog(snapshotId), { wrapper });
    const { result: classificationsResult } = renderHook(() => useClassifications(snapshotId), {
      wrapper,
    });
    await waitFor(() => {
      expect(catalogResult.current.isSuccess).toBe(true);
      expect(classificationsResult.current.isSuccess).toBe(true);
    });
    expect(catalogFetchCount).toBe(1);
    expect(classificationsFetchCount).toBe(1);
    const untouchedTableBefore = catalogResult.current.data?.tables[1];

    const policyId = '00000000-0000-4000-8006-000000000301';
    const otherPolicyId = '00000000-0000-4000-8006-000000000302';
    queryClient.setQueryData(['policies'], [{ id: policyId }]);
    queryClient.setQueryData(['policies', policyId, 'versions', 1], { version: { id: 'ver-1' } });
    queryClient.setQueryData(['policies', policyId, 'subset-estimate', 'hash-1'], {
      estimated_rows: 100,
    });
    queryClient.setQueryData(['policies', policyId, 'privacy-summary', 'hash-target'], {
      policy_id: policyId,
      snapshot_id: snapshotId,
    });
    queryClient.setQueryData(['policies', policyId, 'privacy-summary', 'hash-null'], {
      policy_id: policyId,
      snapshot_id: null,
    });
    queryClient.setQueryData(['policies', policyId, 'privacy-summary', 'hash-absent'], {
      policy_id: policyId,
    });
    queryClient.setQueryData(['policies', otherPolicyId, 'privacy-summary', 'hash-other'], {
      policy_id: otherPolicyId,
      snapshot_id: otherSnapshotId,
    });

    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result: reviewResult } = renderHook(() => useReviewClassifications(snapshotId), {
      wrapper,
    });

    await reviewResult.current.mutateAsync([
      { suggestionId: 'sug-accept', body: { decision: 'accept' } },
      { suggestionId: 'sug-override', body: { decision: 'override', label: 'phi.quasi' } },
      { suggestionId: 'sug-reject', body: { decision: 'reject' } },
    ]);

    // Catalog cache is patched in place for accept + override, unchanged for reject, and untouched tables keep reference equality.
    const patchedCatalog = queryClient.getQueryData<CatalogResponse>([
      'snapshots',
      snapshotId,
      'catalog',
    ]);
    expect(patchedCatalog?.tables[0]?.columns.map((c) => c.classification_label)).toEqual([
      'phi.direct',
      'phi.quasi',
      'public',
    ]);
    expect(patchedCatalog?.tables[1]).toBe(untouchedTableBefore);

    // Unfiltered classifications cache is patched in place with new status, approved_classification, recommended_action, and has_reviewed.
    const patchedUnfiltered = queryClient.getQueryData<{
      pages: ClassificationListResponse[];
    }>(['snapshots', snapshotId, 'classifications', {}]);
    expect(patchedUnfiltered?.pages[0]?.has_reviewed).toBe(true);
    expect(patchedUnfiltered?.pages[0]?.items.map((i) => i.status)).toEqual([
      'accepted',
      'overridden',
      'rejected',
    ]);
    expect(patchedUnfiltered?.pages[0]?.items[0]?.approved_classification?.label).toBe(
      'phi.direct',
    );
    expect(patchedUnfiltered?.pages[0]?.items[1]?.approved_classification?.label).toBe('phi.quasi');
    expect(patchedUnfiltered?.pages[0]?.items[1]?.recommended_action).toBe(
      'generalize_or_date_shift',
    );
    expect(patchedUnfiltered?.pages[0]?.items[2]?.approved_classification).toBeNull();

    // Status-filtered ('pending') cache removes reviewed items and decrements total in place.
    const patchedPending = queryClient.getQueryData<{
      pages: ClassificationListResponse[];
    }>(['snapshots', snapshotId, 'classifications', { status: 'pending' }]);
    expect(patchedPending?.pages[0]?.items).toHaveLength(0);
    expect(patchedPending?.pages[0]?.total).toBe(0);
    expect(patchedPending?.pages[0]?.has_reviewed).toBe(true);

    // Only matching privacy-summary queries are invalidated; catalog and classifications stay fresh with zero refetches.
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    const privacySummaryCall = invalidateSpy.mock.calls.find(
      ([arg]) => JSON.stringify(arg?.queryKey) === JSON.stringify(['policies']),
    );
    expect(typeof privacySummaryCall?.[0]?.predicate).toBe('function');
    expect(queryClient.getQueryState(['snapshots', snapshotId, 'catalog'])?.isInvalidated).toBe(
      false,
    );
    expect(
      queryClient.getQueryState(['snapshots', snapshotId, 'classifications', {}])?.isInvalidated,
    ).toBe(false);
    expect(
      queryClient.getQueryState(['snapshots', otherSnapshotId, 'catalog'])?.isInvalidated,
    ).toBe(false);
    expect(
      queryClient.getQueryState(['snapshots', otherSnapshotId, 'classifications', {}])
        ?.isInvalidated,
    ).toBe(false);
    expect(
      queryClient.getQueryState(['policies', policyId, 'privacy-summary', 'hash-target'])
        ?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(['policies', policyId, 'privacy-summary', 'hash-null'])
        ?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(['policies', policyId, 'privacy-summary', 'hash-absent'])
        ?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(['policies', otherPolicyId, 'privacy-summary', 'hash-other'])
        ?.isInvalidated,
    ).toBe(false);
    expect(queryClient.getQueryState(['policies'])?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(['policies', policyId, 'versions', 1])?.isInvalidated).toBe(
      false,
    );
    expect(
      queryClient.getQueryState(['policies', policyId, 'subset-estimate', 'hash-1'])?.isInvalidated,
    ).toBe(false);
    expect(catalogFetchCount).toBe(1);
    expect(classificationsFetchCount).toBe(1);

    // Returned ClassificationRecord IDs are recorded in the local echo registry.
    expect(hasClassificationReviewEcho('cls-sug-accept')).toBe(true);
    expect(hasClassificationReviewEcho('cls-sug-override')).toBe(true);
    expect(hasClassificationReviewEcho('cls-sug-reject')).toBe(true);
  });

  it('skips all invalidation when all reviews fail and invalidates privacy-summary without snapshot invalidation when snapshotId is null', async () => {
    const snapshotId = '00000000-0000-4000-8004-000000000303';
    const policyId = '00000000-0000-4000-8006-000000000303';
    server.use(
      http.post(`${API_BASE}/classifications/:id/review`, () =>
        HttpResponse.json({ error: { code: 'conflict', message: 'stale' } }, { status: 409 }),
      ),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    queryClient.setQueryData(['snapshots', snapshotId, 'classifications'], []);
    queryClient.setQueryData(['policies'], [{ id: policyId }]);
    queryClient.setQueryData(['policies', policyId, 'privacy-summary', 'hash-1'], {
      policy_id: policyId,
      snapshot_id: snapshotId,
    });
    queryClient.setQueryData(['policies', policyId, 'subset-estimate', 'hash-1'], {
      estimated_rows: 100,
    });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result: failedReview } = renderHook(() => useReviewClassifications(snapshotId), {
      wrapper,
    });
    const failedOutcome = await failedReview.current.mutateAsync([
      { suggestionId: 'sug-fail', body: { decision: 'accept' } },
    ]);
    expect(failedOutcome.reviewed).toBe(0);
    expect(failedOutcome.failures).toHaveLength(1);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Null snapshotId with a succeeding review skips snapshot invalidation but still invalidates privacy-summary queries.
    server.use(
      http.post(`${API_BASE}/classifications/:id/review`, ({ params }) =>
        HttpResponse.json({
          id: `cls-${String(params.id)}`,
          column_id: 'col-1',
          suggestion_id: String(params.id),
          label: 'phi.direct',
          rationale: null,
          reviewed_by: 'user-1',
          version: 1,
          created_at: '2026-12-14T00:00:00Z',
        }),
      ),
    );
    const { result: nullSnapReview } = renderHook(() => useReviewClassifications(null), {
      wrapper,
    });
    const nullOutcome = await nullSnapReview.current.mutateAsync([
      { suggestionId: 'sug-null', body: { decision: 'accept' } },
    ]);
    expect(nullOutcome.reviewed).toBe(1);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    const nullPrivacySummaryCall = invalidateSpy.mock.calls.find(
      ([arg]) => JSON.stringify(arg?.queryKey) === JSON.stringify(['policies']),
    );
    expect(typeof nullPrivacySummaryCall?.[0]?.predicate).toBe('function');
    expect(
      queryClient.getQueryState(['snapshots', snapshotId, 'classifications'])?.isInvalidated,
    ).toBe(false);
    expect(
      queryClient.getQueryState(['policies', policyId, 'privacy-summary', 'hash-1'])?.isInvalidated,
    ).toBe(true);
    expect(queryClient.getQueryState(['policies'])?.isInvalidated).toBe(false);
    expect(
      queryClient.getQueryState(['policies', policyId, 'subset-estimate', 'hash-1'])?.isInvalidated,
    ).toBe(false);
  });
});

describe('useDiscoveryJobs polling behavior with WebSocket connection state', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('pauses active discovery polling while connected and resumes 1,500 ms polling on reconnecting/disconnected', async () => {
    vi.useFakeTimers();
    const connectionId = '00000000-0000-4000-8002-000000000777';
    let getJobsCount = 0;

    server.use(
      http.get(`${API_BASE}/connections/${connectionId}/discovery-jobs`, () => {
        getJobsCount += 1;
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-8013-000000000777',
            connection_id: connectionId,
            status: 'leased',
            requested_by: '00000000-0000-4000-8001-000000000001',
            lease_owner: 'worker-scan-1',
            lease_expires_at: '2026-12-14T00:05:00Z',
            snapshot_id: null,
            tables_discovered: 0,
            suggestions_registered: 0,
            error_detail: null,
            created_at: '2026-12-14T00:00:00Z',
            started_at: '2026-12-14T00:00:05Z',
            finished_at: null,
          },
        ]);
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { rerender, unmount } = render(
      <QueryClientProvider client={queryClient}>
        <RealtimeConnectionContext
          value={{ connectionState: 'connected', transportKind: 'direct-ws' }}
        >
          <ActiveDiscoveryJobsProbe connectionId={connectionId} />
        </RealtimeConnectionContext>
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.getByTestId('discovery-status')).toHaveTextContent('leased');
    expect(getJobsCount).toBe(1);

    // While connected, advancing several 1,500 ms intervals must trigger ZERO polling requests.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(getJobsCount).toBe(1);

    // Transition to 'reconnecting' -> polling resumes at 1,500 ms.
    rerender(
      <QueryClientProvider client={queryClient}>
        <RealtimeConnectionContext
          value={{ connectionState: 'reconnecting', transportKind: 'direct-ws' }}
        >
          <ActiveDiscoveryJobsProbe connectionId={connectionId} />
        </RealtimeConnectionContext>
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_550);
    });
    expect(getJobsCount).toBeGreaterThanOrEqual(2);

    // Transition to 'disconnected' -> polling continues at 1,500 ms.
    const countBeforeDisconnect = getJobsCount;
    rerender(
      <QueryClientProvider client={queryClient}>
        <RealtimeConnectionContext
          value={{ connectionState: 'disconnected', transportKind: 'direct-ws' }}
        >
          <ActiveDiscoveryJobsProbe connectionId={connectionId} />
        </RealtimeConnectionContext>
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_550);
    });
    expect(getJobsCount).toBeGreaterThan(countBeforeDisconnect);

    // Reconnect -> polling pauses again immediately.
    const countAtReconnect = getJobsCount;
    rerender(
      <QueryClientProvider client={queryClient}>
        <RealtimeConnectionContext
          value={{ connectionState: 'connected', transportKind: 'direct-ws' }}
        >
          <ActiveDiscoveryJobsProbe connectionId={connectionId} />
        </RealtimeConnectionContext>
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(getJobsCount).toBe(countAtReconnect);

    unmount();
  });
});

describe('useTriggerDiscovery and useCancelDiscovery overview invalidation', () => {
  it('invalidates both per-connection discovery-jobs and ["connections", "overview"] without touching unrelated connection caches', async () => {
    const targetConnId = '00000000-0000-4000-8002-000000000901';
    const otherConnId = '00000000-0000-4000-8002-000000000902';
    const jobId = '00000000-0000-4000-8013-000000000901';
    server.use(
      http.post(`${API_BASE}/connections/${targetConnId}/discover`, () =>
        HttpResponse.json(
          {
            id: jobId,
            connection_id: targetConnId,
            status: 'pending',
            requested_by: null,
            lease_owner: null,
            lease_expires_at: null,
            snapshot_id: null,
            tables_discovered: 0,
            suggestions_registered: 0,
            error_detail: null,
            created_at: '2026-12-14T00:00:00Z',
            started_at: null,
            finished_at: null,
          },
          { status: 202 },
        ),
      ),
      http.post(`${API_BASE}/connections/${targetConnId}/discovery-jobs/${jobId}/cancel`, () =>
        HttpResponse.json({
          id: jobId,
          connection_id: targetConnId,
          status: 'cancelled',
          requested_by: null,
          lease_owner: null,
          lease_expires_at: null,
          snapshot_id: null,
          tables_discovered: 0,
          suggestions_registered: 0,
          error_detail: null,
          created_at: '2026-12-14T00:00:00Z',
          started_at: null,
          finished_at: '2026-12-14T00:00:05Z',
        }),
      ),
    );

    const makeSeededClient = () => {
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      qc.setQueryData(['connections', 'overview'], []);
      qc.setQueryData(['connections', 'overview', { snapshot_limit: 5 }], []);
      qc.setQueryData(['connections', targetConnId, 'discovery-jobs'], []);
      qc.setQueryData(['connections', targetConnId, 'snapshots'], []);
      qc.setQueryData(['connections', otherConnId, 'discovery-jobs'], []);
      return qc;
    };

    // 1. useTriggerDiscovery
    {
      const qc = makeSeededClient();
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => useTriggerDiscovery(targetConnId), { wrapper });
      await result.current.mutateAsync();

      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ['connections', targetConnId, 'discovery-jobs'],
      });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections', 'overview'] });
      expect(qc.getQueryState(['connections', targetConnId, 'discovery-jobs'])?.isInvalidated).toBe(
        true,
      );
      expect(qc.getQueryState(['connections', 'overview'])?.isInvalidated).toBe(true);
      expect(
        qc.getQueryState(['connections', 'overview', { snapshot_limit: 5 }])?.isInvalidated,
      ).toBe(true);
      expect(qc.getQueryState(['connections', targetConnId, 'snapshots'])?.isInvalidated).toBe(
        false,
      );
      expect(qc.getQueryState(['connections', otherConnId, 'discovery-jobs'])?.isInvalidated).toBe(
        false,
      );
    }

    // 2. useCancelDiscovery
    {
      const qc = makeSeededClient();
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => useCancelDiscovery(targetConnId), { wrapper });
      await result.current.mutateAsync(jobId);

      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ['connections', targetConnId, 'discovery-jobs'],
      });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections', 'overview'] });
      expect(qc.getQueryState(['connections', targetConnId, 'discovery-jobs'])?.isInvalidated).toBe(
        true,
      );
      expect(qc.getQueryState(['connections', 'overview'])?.isInvalidated).toBe(true);
      expect(
        qc.getQueryState(['connections', 'overview', { snapshot_limit: 5 }])?.isInvalidated,
      ).toBe(true);
      expect(qc.getQueryState(['connections', targetConnId, 'snapshots'])?.isInvalidated).toBe(
        false,
      );
      expect(qc.getQueryState(['connections', otherConnId, 'discovery-jobs'])?.isInvalidated).toBe(
        false,
      );
    }
  });
});

describe('useConnectionsOverview refetch race protection', () => {
  it('does not overwrite discovery-jobs that updated while GET /connections/overview was in flight', async () => {
    const connId = '00000000-0000-4000-8002-000000000911';
    const staleJob = {
      id: '00000000-0000-4000-8013-000000000911',
      connection_id: connId,
      status: 'leased',
      requested_by: null,
      lease_owner: 'worker-1',
      lease_expires_at: null,
      snapshot_id: null,
      tables_discovered: 0,
      suggestions_registered: 0,
      error_detail: null,
      created_at: '2026-12-14T00:00:00Z',
      started_at: '2026-12-14T00:00:01Z',
      finished_at: null,
    };
    const freshJob = {
      ...staleJob,
      status: 'completed',
      snapshot_id: 'snap-911',
      tables_discovered: 4,
      finished_at: '2026-12-14T00:00:05Z',
    };

    let resolveOverview!: () => void;
    const overviewInFlight = new Promise<void>((resolve) => {
      resolveOverview = resolve;
    });
    let overviewStarted!: () => void;
    const overviewStartedPromise = new Promise<void>((resolve) => {
      overviewStarted = resolve;
    });

    server.use(
      http.get(`${API_BASE}/connections/overview`, async () => {
        overviewStarted();
        await overviewInFlight;
        return HttpResponse.json([
          {
            connection: {
              id: connId,
              name: 'race-source',
              kind: 'postgres',
              config: { host: 'db.example.com', port: 5432, database: 'claims' },
              secret_id: null,
              created_by: null,
              created_at: '2026-12-14T00:00:00Z',
            },
            snapshots: [],
            total_snapshot_count: 0,
            has_more_snapshots: false,
            discovery_jobs: [staleJob],
          },
        ]);
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(['connections', connId, 'discovery-jobs'], [staleJob]);

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useConnectionsOverview(), { wrapper });

    await overviewStartedPromise;

    // Simulate a faster dedicated discovery-jobs refetch landing while overview is still in flight.
    queryClient.setQueryData(['connections', connId, 'discovery-jobs'], [freshJob]);

    resolveOverview();
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });

    expect(queryClient.getQueryData(['connections', connId, 'discovery-jobs'])).toEqual([freshJob]);
  });

  it('does not overwrite discovery-jobs while a dedicated discovery-jobs fetch is actively in flight', async () => {
    const connId = '00000000-0000-4000-8002-000000000912';
    const staleJob = {
      id: '00000000-0000-4000-8013-000000000912',
      connection_id: connId,
      status: 'pending',
      requested_by: null,
      lease_owner: null,
      lease_expires_at: null,
      snapshot_id: null,
      tables_discovered: 0,
      suggestions_registered: 0,
      error_detail: null,
      created_at: '2026-12-14T00:00:00Z',
      started_at: null,
      finished_at: null,
    };
    const latestJob = {
      ...staleJob,
      status: 'completed',
      snapshot_id: 'snap-912',
      tables_discovered: 7,
      finished_at: '2026-12-14T00:00:06Z',
    };

    let resolveJobsFetch!: () => void;
    const jobsFetchInFlight = new Promise<void>((resolve) => {
      resolveJobsFetch = resolve;
    });
    let jobsFetchStarted!: () => void;
    const jobsFetchStartedPromise = new Promise<void>((resolve) => {
      jobsFetchStarted = resolve;
    });

    server.use(
      http.get(`${API_BASE}/connections/${connId}/discovery-jobs`, async () => {
        jobsFetchStarted();
        await jobsFetchInFlight;
        return HttpResponse.json([latestJob]);
      }),
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: connId,
              name: 'inflight-race-source',
              kind: 'postgres',
              config: { host: 'db.example.com', port: 5432, database: 'claims' },
              secret_id: null,
              created_by: null,
              created_at: '2026-12-14T00:00:00Z',
            },
            snapshots: [],
            total_snapshot_count: 0,
            has_more_snapshots: false,
            discovery_jobs: [staleJob],
          },
        ]),
      ),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // Kick off a dedicated discovery-jobs fetch first and keep it in flight.
    const jobsPromise = queryClient.fetchQuery({
      queryKey: ['connections', connId, 'discovery-jobs'],
      queryFn: async () => {
        const res = await fetch(`${API_BASE}/connections/${connId}/discovery-jobs`);
        return (await res.json()) as unknown[];
      },
    });
    await jobsFetchStartedPromise;

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useConnectionsOverview(), { wrapper });

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });

    // Overview completed while discovery-jobs was fetching; it must not have seeded staleJob.
    expect(queryClient.getQueryData(['connections', connId, 'discovery-jobs'])).toBeUndefined();

    resolveJobsFetch();
    await jobsPromise;
    expect(queryClient.getQueryData(['connections', connId, 'discovery-jobs'])).toEqual([
      latestJob,
    ]);
  });
});

describe('useCreateConnection scoped invalidation', () => {
  it('invalidates ["connections"] exact, ["connections", "overview"], and ["workspaces"] without refetching existing connection snapshots or discovery jobs', async () => {
    const existingConnId = '00000000-0000-4000-8002-000000000801';
    server.use(
      http.post(`${API_BASE}/connections`, () =>
        HttpResponse.json(
          {
            id: '00000000-0000-4000-8002-000000000802',
            name: 'new-scoped-source',
            kind: 'postgres',
            config: { host: 'db.example.com', port: 5432, database: 'claims' },
            secret_id: null,
            created_by: null,
            created_at: '2026-12-14T00:00:00Z',
          },
          { status: 201 },
        ),
      ),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    queryClient.setQueryData(['connections'], []);
    queryClient.setQueryData(['connections', 'overview'], []);
    queryClient.setQueryData(['connections', 'overview', { snapshot_limit: 5 }], []);
    queryClient.setQueryData(['workspaces', { includeArchived: false }], []);
    queryClient.setQueryData(['workspaces', { includeArchived: true }], []);
    queryClient.setQueryData(['connections', existingConnId, 'snapshots'], []);
    queryClient.setQueryData(['connections', existingConnId, 'discovery-jobs'], []);
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => useCreateConnection(), { wrapper });
    await result.current.mutateAsync({
      name: 'new-scoped-source',
      kind: 'postgres',
      config: { host: 'db.example.com', port: 5432, database: 'claims' },
      secret_id: null,
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections'], exact: true });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections', 'overview'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['workspaces'] });
    expect(queryClient.getQueryState(['connections'])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(['connections', 'overview'])?.isInvalidated).toBe(true);
    expect(
      queryClient.getQueryState(['connections', 'overview', { snapshot_limit: 5 }])?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(['workspaces', { includeArchived: false }])?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(['workspaces', { includeArchived: true }])?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(['connections', existingConnId, 'snapshots'])?.isInvalidated,
    ).toBe(false);
    expect(
      queryClient.getQueryState(['connections', existingConnId, 'discovery-jobs'])?.isInvalidated,
    ).toBe(false);
  });

  it('useUpdateConnection, useDeleteConnection, useCreatePipeline, useUpdatePipeline, and useDeletePipeline invalidate ["connections"] exact and overview/workspace caches without touching per-connection child caches', async () => {
    const connIds = Array.from(
      { length: 5 },
      (_, idx) => `00000000-0000-4000-8002-00000000081${idx}`,
    );
    const targetConnId = connIds[0]!;
    const targetPipelineId = '00000000-0000-4000-800a-000000000801';

    server.use(
      http.patch(`${API_BASE}/connections/${targetConnId}`, () =>
        HttpResponse.json({
          id: targetConnId,
          name: 'updated-source',
          kind: 'postgres',
          config: { host: 'db2.example.com', port: 5432, database: 'claims' },
          secret_id: null,
          created_by: null,
          created_at: '2026-12-14T00:00:00Z',
        }),
      ),
      http.delete(`${API_BASE}/connections/${targetConnId}`, () =>
        HttpResponse.json({ deleted: true }),
      ),
      http.post(`${API_BASE}/pipelines`, () =>
        HttpResponse.json(
          {
            id: targetPipelineId,
            name: 'created-pipeline',
            connection_id: targetConnId,
            sink_id: '00000000-0000-4000-8003-000000000001',
            policy_id: '00000000-0000-4000-8008-000000000001',
            policy_version: 1,
            target_table: 'claims_out',
            schedule_cron: null,
            enabled: true,
            created_by: null,
            created_at: '2026-12-14T00:00:00Z',
          },
          { status: 201 },
        ),
      ),
      http.patch(`${API_BASE}/pipelines/${targetPipelineId}`, () =>
        HttpResponse.json({
          id: targetPipelineId,
          name: 'updated-pipeline',
          connection_id: targetConnId,
          sink_id: '00000000-0000-4000-8003-000000000001',
          policy_id: '00000000-0000-4000-8008-000000000001',
          policy_version: 1,
          target_table: 'claims_out',
          schedule_cron: null,
          enabled: true,
          created_by: null,
          created_at: '2026-12-14T00:00:00Z',
        }),
      ),
      http.delete(`${API_BASE}/pipelines/${targetPipelineId}`, () =>
        HttpResponse.json({ deleted: true }),
      ),
    );

    const makeSeededClient = () => {
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      qc.setQueryData(['connections'], []);
      qc.setQueryData(['connections', 'overview'], []);
      qc.setQueryData(['connections', 'overview', { snapshot_limit: 5 }], []);
      qc.setQueryData(['workspaces', { includeArchived: false }], []);
      qc.setQueryData(['workspaces', { includeArchived: true }], []);
      for (const id of connIds) {
        qc.setQueryData(['connections', id, 'snapshots'], []);
        qc.setQueryData(['connections', id, 'discovery-jobs'], []);
      }
      qc.setQueryData(['pipelines'], []);
      qc.setQueryData(['sinks'], []);
      qc.setQueryData(['runs', 'list', {}], []);
      return qc;
    };

    const assertOverviewInvalidated = (qc: QueryClient) => {
      expect(qc.getQueryState(['connections', 'overview'])?.isInvalidated).toBe(true);
      expect(
        qc.getQueryState(['connections', 'overview', { snapshot_limit: 5 }])?.isInvalidated,
      ).toBe(true);
    };

    const assertWorkspacesInvalidated = (qc: QueryClient, expected: boolean) => {
      expect(qc.getQueryState(['workspaces', { includeArchived: false }])?.isInvalidated).toBe(
        expected,
      );
      expect(qc.getQueryState(['workspaces', { includeArchived: true }])?.isInvalidated).toBe(
        expected,
      );
    };

    const assertChildCachesUntouched = (qc: QueryClient, ids: readonly string[]) => {
      for (const id of ids) {
        expect(qc.getQueryState(['connections', id, 'snapshots'])?.isInvalidated).toBe(false);
        expect(qc.getQueryState(['connections', id, 'discovery-jobs'])?.isInvalidated).toBe(false);
      }
    };

    // 1. useUpdateConnection
    {
      const qc = makeSeededClient();
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => useUpdateConnection(), { wrapper });
      await result.current.mutateAsync({
        id: targetConnId,
        body: { name: 'updated-source' },
      });

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections'], exact: true });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections', 'overview'] });
      expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['workspaces'] });
      expect(qc.getQueryState(['connections'])?.isInvalidated).toBe(true);
      assertOverviewInvalidated(qc);
      assertWorkspacesInvalidated(qc, false);
      assertChildCachesUntouched(qc, connIds);
    }

    // 2. useDeleteConnection
    {
      const qc = makeSeededClient();
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      const removeSpy = vi.spyOn(qc, 'removeQueries');
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => useDeleteConnection(), { wrapper });
      await result.current.mutateAsync(targetConnId);

      expect(removeSpy).toHaveBeenCalledWith({ queryKey: ['connections', targetConnId] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections'], exact: true });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections', 'overview'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['workspaces'] });
      expect(qc.getQueryState(['connections'])?.isInvalidated).toBe(true);
      assertOverviewInvalidated(qc);
      assertWorkspacesInvalidated(qc, true);
      expect(qc.getQueryState(['connections', targetConnId, 'snapshots'])).toBeUndefined();
      expect(qc.getQueryState(['connections', targetConnId, 'discovery-jobs'])).toBeUndefined();
      assertChildCachesUntouched(qc, connIds.slice(1));
    }

    // 3. useCreatePipeline
    {
      const qc = makeSeededClient();
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => useCreatePipeline(), { wrapper });
      await result.current.mutateAsync({
        name: 'created-pipeline',
        connection_id: targetConnId,
        sink_id: '00000000-0000-4000-8003-000000000001',
        policy_id: '00000000-0000-4000-8008-000000000001',
        policy_version: 1,
        target_mode: 'lake',
      });

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections'], exact: true });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections', 'overview'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['workspaces'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['pipelines'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sinks'] });
      expect(qc.getQueryState(['connections'])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(['pipelines'])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(['sinks'])?.isInvalidated).toBe(true);
      assertOverviewInvalidated(qc);
      assertWorkspacesInvalidated(qc, true);
      assertChildCachesUntouched(qc, connIds);
    }

    // 4. useUpdatePipeline
    {
      const qc = makeSeededClient();
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => useUpdatePipeline(), { wrapper });
      await result.current.mutateAsync({
        pipelineId: targetPipelineId,
        body: { name: 'updated-pipeline' },
      });

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections'], exact: true });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections', 'overview'] });
      expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['workspaces'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['pipelines'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sinks'] });
      expect(qc.getQueryState(['connections'])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(['pipelines'])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(['sinks'])?.isInvalidated).toBe(true);
      assertOverviewInvalidated(qc);
      assertWorkspacesInvalidated(qc, false);
      assertChildCachesUntouched(qc, connIds);
    }

    // 5. useDeletePipeline
    {
      const qc = makeSeededClient();
      const cachedRunId = '00000000-0000-4000-800c-000000000801';
      qc.setQueryData(['runs', 'list', { pipeline_id: targetPipelineId }], []);
      qc.setQueryData(['runs', cachedRunId], { id: cachedRunId, status: 'committed' });
      qc.setQueryData(['runs', cachedRunId, 'compliance-report'], { run_id: cachedRunId });
      qc.setQueryData(['runs', cachedRunId, 'lineage'], { run_id: cachedRunId });
      qc.setQueryData(['runs', cachedRunId, 'logs', {}], { logs: [] });
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => useDeletePipeline(), { wrapper });
      await result.current.mutateAsync(targetPipelineId);

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections'], exact: true });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections', 'overview'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['workspaces'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['pipelines'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sinks'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['runs', 'list'] });
      expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['runs'] });
      expect(qc.getQueryState(['connections'])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(['pipelines'])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(['sinks'])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(['runs', 'list', {}])?.isInvalidated).toBe(true);
      expect(
        qc.getQueryState(['runs', 'list', { pipeline_id: targetPipelineId }])?.isInvalidated,
      ).toBe(true);
      expect(qc.getQueryState(['runs', cachedRunId])?.isInvalidated).toBe(false);
      expect(qc.getQueryState(['runs', cachedRunId, 'compliance-report'])?.isInvalidated).toBe(
        false,
      );
      expect(qc.getQueryState(['runs', cachedRunId, 'lineage'])?.isInvalidated).toBe(false);
      expect(qc.getQueryState(['runs', cachedRunId, 'logs', {}])?.isInvalidated).toBe(false);
      assertOverviewInvalidated(qc);
      assertWorkspacesInvalidated(qc, true);
      assertChildCachesUntouched(qc, connIds);
    }
  });
});

describe('scoped run mutation invalidations', () => {
  const targetPipelineId = '00000000-0000-4000-800a-000000000951';
  const otherPipelineId = '00000000-0000-4000-800a-000000000952';
  const targetRunId = '00000000-0000-4000-800c-000000000951';
  const otherRunId = '00000000-0000-4000-800c-000000000952';
  const defaultTimelineFilter = {
    event_types: null,
    timeframe: null,
    from: null,
    to: null,
    limit: 25,
    offset: 0,
  };

  function makeMockRun(
    id: string,
    status: 'pending' | 'running' | 'aborted' | 'failed',
    pipelineId: string | null = targetPipelineId,
  ) {
    return {
      id,
      pipeline_id: pipelineId,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status,
      read_mode: 'selective',
      partitions: [],
      rows_in: 100,
      rows_out: 95,
      bytes_written: 4096,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-14T00:00:00Z',
      finished_at: status === 'aborted' ? '2026-12-14T00:01:00Z' : null,
      commit_id: null,
      stage_id: `stage-${id.slice(-3)}`,
      error_message: null,
      created_at: '2026-12-14T00:00:00Z',
    };
  }

  function makeSeededRunClient() {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    qc.setQueryData(['runs', 'list', {}], { runs: [], total: 0 });
    qc.setQueryData(['runs', 'list', { pipeline_id: targetPipelineId }], { runs: [], total: 0 });
    qc.setQueryData(['runs', targetRunId], makeMockRun(targetRunId, 'running'));
    qc.setQueryData(['runs', targetRunId, 'compliance-report'], { run_id: targetRunId });
    qc.setQueryData(['runs', targetRunId, 'lineage'], { run_id: targetRunId });
    qc.setQueryData(['runs', targetRunId, 'logs', {}], { logs: [] });
    qc.setQueryData(['runs', targetRunId, 'logs', { level: 'error' }], { logs: [] });
    qc.setQueryData(['runs', otherRunId], makeMockRun(otherRunId, 'running'));
    qc.setQueryData(['runs', otherRunId, 'compliance-report'], { run_id: otherRunId });
    qc.setQueryData(['runs', otherRunId, 'lineage'], { run_id: otherRunId });
    qc.setQueryData(['runs', otherRunId, 'logs', {}], { logs: [] });
    qc.setQueryData(['pipeline-sync-summary', targetPipelineId, 8], {
      pipeline_id: targetPipelineId,
      runs: [],
      tables: [],
    });
    qc.setQueryData(['pipeline-sync-summary', otherPipelineId, 8], {
      pipeline_id: otherPipelineId,
      runs: [],
      tables: [],
    });
    qc.setQueryData(['pipeline-timeline', targetPipelineId, defaultTimelineFilter], {
      events: [],
      total: 0,
      limit: 25,
      offset: 0,
    });
    qc.setQueryData(['pipeline-timeline', otherPipelineId, defaultTimelineFilter], {
      events: [],
      total: 0,
      limit: 25,
      offset: 0,
    });
    qc.setQueryData(['pipeline-health-summary'], { counts: { running: 0 } });
    return qc;
  }

  function makePipelinePanelHandlers() {
    const counts = {
      targetSyncSummary: 0,
      otherSyncSummary: 0,
      targetTimeline: 0,
      otherTimeline: 0,
    };
    const handlers = [
      http.get(`${API_BASE}/pipelines/${targetPipelineId}/sync-summary`, () => {
        counts.targetSyncSummary += 1;
        return HttpResponse.json({ pipeline_id: targetPipelineId, runs: [], tables: [] });
      }),
      http.get(`${API_BASE}/pipelines/${otherPipelineId}/sync-summary`, () => {
        counts.otherSyncSummary += 1;
        return HttpResponse.json({ pipeline_id: otherPipelineId, runs: [], tables: [] });
      }),
      http.get(`${API_BASE}/pipelines/${targetPipelineId}/timeline`, () => {
        counts.targetTimeline += 1;
        return HttpResponse.json({ events: [], total: 0, limit: 25, offset: 0 });
      }),
      http.get(`${API_BASE}/pipelines/${otherPipelineId}/timeline`, () => {
        counts.otherTimeline += 1;
        return HttpResponse.json({ events: [], total: 0, limit: 25, offset: 0 });
      }),
    ];
    return { counts, handlers };
  }

  function makeWrapper(qc: QueryClient) {
    return ({ children }: { children: ReactNode }) => (
      <RealtimeConnectionContext
        value={{ connectionState: 'connected', transportKind: 'direct-ws' }}
      >
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      </RealtimeConnectionContext>
    );
  }

  function assertUnrelatedRunCachesFresh(qc: QueryClient) {
    expect(qc.getQueryState(['runs', otherRunId])?.isInvalidated).toBe(false);
    expect(qc.getQueryState(['runs', otherRunId, 'compliance-report'])?.isInvalidated).toBe(false);
    expect(qc.getQueryState(['runs', otherRunId, 'lineage'])?.isInvalidated).toBe(false);
    expect(qc.getQueryState(['runs', otherRunId, 'logs', {}])?.isInvalidated).toBe(false);
  }

  function assertOtherPipelineCachesFresh(qc: QueryClient) {
    expect(qc.getQueryState(['pipeline-sync-summary', otherPipelineId, 8])?.isInvalidated).toBe(
      false,
    );
    expect(
      qc.getQueryState(['pipeline-timeline', otherPipelineId, defaultTimelineFilter])
        ?.isInvalidated,
    ).toBe(false);
  }

  it('useStartRun invalidates only ["runs", "list"] and the mutated pipeline caches while keeping unrelated pipelines and sub-resource caches fresh without refetching', async () => {
    const startedRun = makeMockRun(targetRunId, 'pending');
    let getRunRequests = 0;
    const panelApi = makePipelinePanelHandlers();

    server.use(
      ...panelApi.handlers,
      http.post(`${API_BASE}/pipelines/${targetPipelineId}/runs`, () =>
        HttpResponse.json(startedRun, { status: 201 }),
      ),
      http.get(`${API_BASE}/runs/${targetRunId}`, () => {
        getRunRequests += 1;
        return HttpResponse.json(startedRun);
      }),
    );

    const qc = makeSeededRunClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    const { result } = renderHook(
      () => ({
        startRun: useStartRun(),
        runQuery: useRun(targetRunId),
        targetSync: usePipelineSyncSummary(targetPipelineId, { enabled: true }),
        otherSync: usePipelineSyncSummary(otherPipelineId, { enabled: true }),
        targetTimeline: usePipelineTimeline(targetPipelineId, {}, { enabled: true }),
        otherTimeline: usePipelineTimeline(otherPipelineId, {}, { enabled: true }),
      }),
      { wrapper: makeWrapper(qc) },
    );

    await waitFor(() => {
      expect(result.current.runQuery.isFetched).toBe(true);
      expect(result.current.runQuery.isFetching).toBe(false);
      expect(panelApi.counts.targetSyncSummary).toBe(1);
      expect(panelApi.counts.otherSyncSummary).toBe(1);
      expect(panelApi.counts.targetTimeline).toBe(1);
      expect(panelApi.counts.otherTimeline).toBe(1);
      expect(result.current.targetSync.isFetching).toBe(false);
      expect(result.current.otherSync.isFetching).toBe(false);
      expect(result.current.targetTimeline.isFetching).toBe(false);
      expect(result.current.otherTimeline.isFetching).toBe(false);
    });
    const requestsBeforeMutation = getRunRequests;
    const panelCountsBefore = { ...panelApi.counts };

    await act(async () => {
      await result.current.startRun.mutateAsync({
        pipelineId: targetPipelineId,
        body: {},
      });
    });

    await waitFor(() => {
      expect(panelApi.counts.targetSyncSummary).toBe(panelCountsBefore.targetSyncSummary + 1);
      expect(panelApi.counts.targetTimeline).toBe(panelCountsBefore.targetTimeline + 1);
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['runs', 'list'] });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['pipeline-sync-summary', targetPipelineId],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['pipeline-timeline', targetPipelineId],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['pipeline-health-summary'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['runs'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['pipeline-sync-summary'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['pipeline-timeline'] });
    expect(qc.getQueryState(['runs', 'list', {}])?.isInvalidated).toBe(true);
    expect(
      qc.getQueryState(['runs', 'list', { pipeline_id: targetPipelineId }])?.isInvalidated,
    ).toBe(true);
    expect(qc.getQueryState(['pipeline-health-summary'])?.isInvalidated).toBe(true);
    expect(qc.getQueryData(['runs', targetRunId])).toEqual(startedRun);
    expect(qc.getQueryState(['runs', targetRunId])?.isInvalidated).toBe(false);
    expect(getRunRequests).toBe(requestsBeforeMutation);
    expect(panelApi.counts.otherSyncSummary).toBe(panelCountsBefore.otherSyncSummary);
    expect(panelApi.counts.otherTimeline).toBe(panelCountsBefore.otherTimeline);
    expect(qc.getQueryState(['runs', targetRunId, 'compliance-report'])?.isInvalidated).toBe(false);
    expect(qc.getQueryState(['runs', targetRunId, 'lineage'])?.isInvalidated).toBe(false);
    expect(qc.getQueryState(['runs', targetRunId, 'logs', {}])?.isInvalidated).toBe(false);
    assertUnrelatedRunCachesFresh(qc);
    assertOtherPipelineCachesFresh(qc);
  });

  it('useClearPipeline invalidates only the mutated pipeline sync-summary cache without refetching unrelated pipelines or timeline caches', async () => {
    const clearRun = makeMockRun(targetRunId, 'pending', null);
    const panelApi = makePipelinePanelHandlers();

    server.use(
      ...panelApi.handlers,
      http.post(`${API_BASE}/pipelines/${targetPipelineId}/clear`, () =>
        HttpResponse.json(clearRun, { status: 201 }),
      ),
    );

    const qc = makeSeededRunClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    const { result } = renderHook(
      () => ({
        clearPipeline: useClearPipeline(),
        targetSync: usePipelineSyncSummary(targetPipelineId, { enabled: true }),
        otherSync: usePipelineSyncSummary(otherPipelineId, { enabled: true }),
        targetTimeline: usePipelineTimeline(targetPipelineId, {}, { enabled: true }),
        otherTimeline: usePipelineTimeline(otherPipelineId, {}, { enabled: true }),
      }),
      { wrapper: makeWrapper(qc) },
    );

    await waitFor(() => {
      expect(panelApi.counts.targetSyncSummary).toBe(1);
      expect(panelApi.counts.otherSyncSummary).toBe(1);
      expect(panelApi.counts.targetTimeline).toBe(1);
      expect(panelApi.counts.otherTimeline).toBe(1);
      expect(result.current.targetSync.isFetching).toBe(false);
      expect(result.current.otherSync.isFetching).toBe(false);
      expect(result.current.targetTimeline.isFetching).toBe(false);
      expect(result.current.otherTimeline.isFetching).toBe(false);
    });
    const panelCountsBefore = { ...panelApi.counts };

    await act(async () => {
      await result.current.clearPipeline.mutateAsync({
        pipelineId: targetPipelineId,
        body: {},
      });
    });

    await waitFor(() => {
      expect(panelApi.counts.targetSyncSummary).toBe(panelCountsBefore.targetSyncSummary + 1);
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['runs', 'list'] });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['pipeline-sync-summary', targetPipelineId],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['pipeline-health-summary'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['pipeline-sync-summary'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['pipeline-timeline'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({
      queryKey: ['pipeline-timeline', targetPipelineId],
    });
    expect(panelApi.counts.otherSyncSummary).toBe(panelCountsBefore.otherSyncSummary);
    expect(panelApi.counts.targetTimeline).toBe(panelCountsBefore.targetTimeline);
    expect(panelApi.counts.otherTimeline).toBe(panelCountsBefore.otherTimeline);
    expect(
      qc.getQueryState(['pipeline-timeline', targetPipelineId, defaultTimelineFilter])
        ?.isInvalidated,
    ).toBe(false);
    assertOtherPipelineCachesFresh(qc);
  });

  it('useAbortRun invalidates ["runs", "list"], target run logs, and the mutated pipeline caches without refetching the run detail or unrelated pipelines', async () => {
    const abortedRun = makeMockRun(targetRunId, 'aborted');
    let getRunRequests = 0;
    const panelApi = makePipelinePanelHandlers();

    server.use(
      ...panelApi.handlers,
      http.post(`${API_BASE}/runs/${targetRunId}/abort`, () => HttpResponse.json(abortedRun)),
      http.get(`${API_BASE}/runs/${targetRunId}`, () => {
        getRunRequests += 1;
        return HttpResponse.json(abortedRun);
      }),
    );

    const qc = makeSeededRunClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    const { result } = renderHook(
      () => ({
        abortRun: useAbortRun(),
        runQuery: useRun(targetRunId),
        targetSync: usePipelineSyncSummary(targetPipelineId, { enabled: true }),
        otherSync: usePipelineSyncSummary(otherPipelineId, { enabled: true }),
        targetTimeline: usePipelineTimeline(targetPipelineId, {}, { enabled: true }),
        otherTimeline: usePipelineTimeline(otherPipelineId, {}, { enabled: true }),
      }),
      { wrapper: makeWrapper(qc) },
    );

    await waitFor(() => {
      expect(result.current.runQuery.isFetched).toBe(true);
      expect(result.current.runQuery.isFetching).toBe(false);
      expect(panelApi.counts.targetSyncSummary).toBe(1);
      expect(panelApi.counts.otherSyncSummary).toBe(1);
      expect(panelApi.counts.targetTimeline).toBe(1);
      expect(panelApi.counts.otherTimeline).toBe(1);
      expect(result.current.targetSync.isFetching).toBe(false);
      expect(result.current.otherSync.isFetching).toBe(false);
      expect(result.current.targetTimeline.isFetching).toBe(false);
      expect(result.current.otherTimeline.isFetching).toBe(false);
    });
    const requestsBeforeMutation = getRunRequests;
    const panelCountsBefore = { ...panelApi.counts };

    await act(async () => {
      await result.current.abortRun.mutateAsync({
        runId: targetRunId,
        body: { reason: 'operator requested abort' },
      });
    });

    await waitFor(() => {
      expect(panelApi.counts.targetSyncSummary).toBe(panelCountsBefore.targetSyncSummary + 1);
      expect(panelApi.counts.targetTimeline).toBe(panelCountsBefore.targetTimeline + 1);
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['runs', 'list'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['runs', targetRunId, 'logs'] });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['pipeline-sync-summary', targetPipelineId],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['pipeline-timeline', targetPipelineId],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['pipeline-health-summary'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['runs'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['pipeline-sync-summary'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['pipeline-timeline'] });
    expect(qc.getQueryState(['runs', 'list', {}])?.isInvalidated).toBe(true);
    expect(
      qc.getQueryState(['runs', 'list', { pipeline_id: targetPipelineId }])?.isInvalidated,
    ).toBe(true);
    expect(qc.getQueryData(['runs', targetRunId])).toEqual(abortedRun);
    expect(qc.getQueryState(['runs', targetRunId])?.isInvalidated).toBe(false);
    expect(getRunRequests).toBe(requestsBeforeMutation);
    expect(panelApi.counts.otherSyncSummary).toBe(panelCountsBefore.otherSyncSummary);
    expect(panelApi.counts.otherTimeline).toBe(panelCountsBefore.otherTimeline);
    expect(qc.getQueryState(['runs', targetRunId, 'logs', {}])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['runs', targetRunId, 'logs', { level: 'error' }])?.isInvalidated).toBe(
      true,
    );
    expect(qc.getQueryState(['runs', targetRunId, 'compliance-report'])?.isInvalidated).toBe(false);
    expect(qc.getQueryState(['runs', targetRunId, 'lineage'])?.isInvalidated).toBe(false);
    assertUnrelatedRunCachesFresh(qc);
    assertOtherPipelineCachesFresh(qc);
  });

  it('useRetryFailedPartitions invalidates ["runs", "list"], target run logs, and the mutated pipeline caches without refetching the run detail or unrelated pipelines', async () => {
    const retriedRun = makeMockRun(targetRunId, 'running');
    let getRunRequests = 0;
    const panelApi = makePipelinePanelHandlers();

    server.use(
      ...panelApi.handlers,
      http.post(`${API_BASE}/runs/${targetRunId}/retry-failed`, () =>
        HttpResponse.json(retriedRun),
      ),
      http.get(`${API_BASE}/runs/${targetRunId}`, () => {
        getRunRequests += 1;
        return HttpResponse.json(retriedRun);
      }),
    );

    const qc = makeSeededRunClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    const { result } = renderHook(
      () => ({
        retryFailed: useRetryFailedPartitions(),
        runQuery: useRun(targetRunId),
        targetSync: usePipelineSyncSummary(targetPipelineId, { enabled: true }),
        otherSync: usePipelineSyncSummary(otherPipelineId, { enabled: true }),
        targetTimeline: usePipelineTimeline(targetPipelineId, {}, { enabled: true }),
        otherTimeline: usePipelineTimeline(otherPipelineId, {}, { enabled: true }),
      }),
      { wrapper: makeWrapper(qc) },
    );

    await waitFor(() => {
      expect(result.current.runQuery.isFetched).toBe(true);
      expect(result.current.runQuery.isFetching).toBe(false);
      expect(panelApi.counts.targetSyncSummary).toBe(1);
      expect(panelApi.counts.otherSyncSummary).toBe(1);
      expect(panelApi.counts.targetTimeline).toBe(1);
      expect(panelApi.counts.otherTimeline).toBe(1);
      expect(result.current.targetSync.isFetching).toBe(false);
      expect(result.current.otherSync.isFetching).toBe(false);
      expect(result.current.targetTimeline.isFetching).toBe(false);
      expect(result.current.otherTimeline.isFetching).toBe(false);
    });
    const requestsBeforeMutation = getRunRequests;
    const panelCountsBefore = { ...panelApi.counts };

    await act(async () => {
      await result.current.retryFailed.mutateAsync({
        runId: targetRunId,
      });
    });

    await waitFor(() => {
      expect(panelApi.counts.targetSyncSummary).toBe(panelCountsBefore.targetSyncSummary + 1);
      expect(panelApi.counts.targetTimeline).toBe(panelCountsBefore.targetTimeline + 1);
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['runs', 'list'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['runs', targetRunId, 'logs'] });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['pipeline-sync-summary', targetPipelineId],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['pipeline-timeline', targetPipelineId],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['pipeline-health-summary'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['runs'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['pipeline-sync-summary'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['pipeline-timeline'] });
    expect(qc.getQueryState(['runs', 'list', {}])?.isInvalidated).toBe(true);
    expect(
      qc.getQueryState(['runs', 'list', { pipeline_id: targetPipelineId }])?.isInvalidated,
    ).toBe(true);
    expect(qc.getQueryData(['runs', targetRunId])).toEqual(retriedRun);
    expect(qc.getQueryState(['runs', targetRunId])?.isInvalidated).toBe(false);
    expect(getRunRequests).toBe(requestsBeforeMutation);
    expect(panelApi.counts.otherSyncSummary).toBe(panelCountsBefore.otherSyncSummary);
    expect(panelApi.counts.otherTimeline).toBe(panelCountsBefore.otherTimeline);
    expect(qc.getQueryState(['runs', targetRunId, 'logs', {}])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['runs', targetRunId, 'logs', { level: 'error' }])?.isInvalidated).toBe(
      true,
    );
    expect(qc.getQueryState(['runs', targetRunId, 'compliance-report'])?.isInvalidated).toBe(false);
    expect(qc.getQueryState(['runs', targetRunId, 'lineage'])?.isInvalidated).toBe(false);
    assertUnrelatedRunCachesFresh(qc);
    assertOtherPipelineCachesFresh(qc);
  });

  it('falls back to variables.pipelineId for useStartRun and unscoped prefixes for useAbortRun and useRetryFailedPartitions when run.pipeline_id is null', async () => {
    server.use(
      http.post(`${API_BASE}/pipelines/${targetPipelineId}/runs`, () =>
        HttpResponse.json(makeMockRun(targetRunId, 'pending', null), { status: 201 }),
      ),
      http.post(`${API_BASE}/runs/${targetRunId}/abort`, () =>
        HttpResponse.json(makeMockRun(targetRunId, 'aborted', null)),
      ),
      http.post(`${API_BASE}/runs/${targetRunId}/retry-failed`, () =>
        HttpResponse.json(makeMockRun(targetRunId, 'running', null)),
      ),
    );

    // 1. useStartRun falls back to variables.pipelineId when run.pipeline_id is null
    {
      const qc = makeSeededRunClient();
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      const { result } = renderHook(() => useStartRun(), { wrapper: makeWrapper(qc) });

      await act(async () => {
        await result.current.mutateAsync({ pipelineId: targetPipelineId, body: {} });
      });

      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ['pipeline-sync-summary', targetPipelineId],
      });
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ['pipeline-timeline', targetPipelineId],
      });
      expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['pipeline-sync-summary'] });
      expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['pipeline-timeline'] });
      expect(qc.getQueryState(['pipeline-sync-summary', targetPipelineId, 8])?.isInvalidated).toBe(
        true,
      );
      expect(
        qc.getQueryState(['pipeline-timeline', targetPipelineId, defaultTimelineFilter])
          ?.isInvalidated,
      ).toBe(true);
      assertOtherPipelineCachesFresh(qc);
    }

    // 2. useAbortRun falls back to unscoped prefixes when run.pipeline_id is null
    {
      const qc = makeSeededRunClient();
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      const { result } = renderHook(() => useAbortRun(), { wrapper: makeWrapper(qc) });

      await act(async () => {
        await result.current.mutateAsync({
          runId: targetRunId,
          body: { reason: 'abort without pipeline_id' },
        });
      });

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['pipeline-sync-summary'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['pipeline-timeline'] });
      expect(qc.getQueryState(['pipeline-sync-summary', targetPipelineId, 8])?.isInvalidated).toBe(
        true,
      );
      expect(qc.getQueryState(['pipeline-sync-summary', otherPipelineId, 8])?.isInvalidated).toBe(
        true,
      );
      expect(
        qc.getQueryState(['pipeline-timeline', targetPipelineId, defaultTimelineFilter])
          ?.isInvalidated,
      ).toBe(true);
      expect(
        qc.getQueryState(['pipeline-timeline', otherPipelineId, defaultTimelineFilter])
          ?.isInvalidated,
      ).toBe(true);
    }

    // 3. useRetryFailedPartitions falls back to unscoped prefixes when run.pipeline_id is null
    {
      const qc = makeSeededRunClient();
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      const { result } = renderHook(() => useRetryFailedPartitions(), {
        wrapper: makeWrapper(qc),
      });

      await act(async () => {
        await result.current.mutateAsync({ runId: targetRunId });
      });

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['pipeline-sync-summary'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['pipeline-timeline'] });
      expect(qc.getQueryState(['pipeline-sync-summary', targetPipelineId, 8])?.isInvalidated).toBe(
        true,
      );
      expect(qc.getQueryState(['pipeline-sync-summary', otherPipelineId, 8])?.isInvalidated).toBe(
        true,
      );
      expect(
        qc.getQueryState(['pipeline-timeline', targetPipelineId, defaultTimelineFilter])
          ?.isInvalidated,
      ).toBe(true);
      expect(
        qc.getQueryState(['pipeline-timeline', otherPipelineId, defaultTimelineFilter])
          ?.isInvalidated,
      ).toBe(true);
    }
  });
});

describe('scoped policy mutation invalidations', () => {
  it('useCreatePolicy, useCreatePolicyVersion, useSubmitPolicyVersion, and usePolicyDecision invalidate both policy list keys while preserving unrelated cached policy exports', async () => {
    const targetPolicyId = '00000000-0000-4000-8008-000000000901';
    const otherPolicyId = '00000000-0000-4000-8008-000000000902';

    server.use(
      http.post(`${API_BASE}/policies`, () =>
        HttpResponse.json(
          {
            id: '00000000-0000-4000-8008-000000000903',
            name: 'scoped-policy',
            description: '',
            environment: 'lower-env',
            target_mode: 'lake',
            connection_id: '00000000-0000-4000-8002-000000000001',
            sink_id: '00000000-0000-4000-8003-000000000001',
            latest_version: 0,
            latest_version_state: null,
            created_by: null,
            created_at: '2026-12-14T00:00:00Z',
          },
          { status: 201 },
        ),
      ),
      http.post(`${API_BASE}/policies/${targetPolicyId}/versions`, () =>
        HttpResponse.json(
          {
            id: '00000000-0000-4000-8009-000000000901',
            policy_id: targetPolicyId,
            version: 2,
            state: 'draft',
            author_id: '00000000-0000-4000-8001-000000000002',
            definition: { tables: [] },
            definition_hash: 'hash-v2',
            created_at: '2026-12-14T00:00:00Z',
            submitted_at: null,
            finalized_at: null,
          },
          { status: 201 },
        ),
      ),
      http.post(`${API_BASE}/policies/${targetPolicyId}/versions/2/submit`, () =>
        HttpResponse.json({
          id: '00000000-0000-4000-8009-000000000901',
          policy_id: targetPolicyId,
          version: 2,
          state: 'in_review',
          author_id: '00000000-0000-4000-8001-000000000002',
          definition: { tables: [] },
          definition_hash: 'hash-v2',
          created_at: '2026-12-14T00:00:00Z',
          submitted_at: '2026-12-14T00:01:00Z',
          finalized_at: null,
        }),
      ),
      http.post(`${API_BASE}/policies/${targetPolicyId}/versions/2/approve`, () =>
        HttpResponse.json({
          id: '00000000-0000-4000-8009-000000000901',
          policy_id: targetPolicyId,
          version: 2,
          state: 'approved',
          author_id: '00000000-0000-4000-8001-000000000002',
          definition: { tables: [] },
          definition_hash: 'hash-v2',
          created_at: '2026-12-14T00:00:00Z',
          submitted_at: '2026-12-14T00:01:00Z',
          finalized_at: '2026-12-14T00:02:00Z',
        }),
      ),
    );

    const makeClient = () => {
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      qc.setQueryData(['policies'], []);
      qc.setQueryData(['policies', 'include-archived'], []);
      qc.setQueryData(
        ['approvals', 'queue', { showAll: false, includePolicyIds: [], versionId: null }],
        [],
      );
      qc.setQueryData(['policies', otherPolicyId, 'versions', 1], { export_version: '1' });
      qc.setQueryData(['policies', targetPolicyId, 'versions', 1], { export_version: '1' });
      qc.setQueryData(['policies', targetPolicyId, 'versions', 2], { export_version: '1' });
      qc.setQueryData(['policies', targetPolicyId, 'versions-list', 'all', 'summary'], []);
      return qc;
    };

    // 1. useCreatePolicy invalidates both policy list keys + ['approvals', 'queue'], preserving exports.
    {
      const qc = makeClient();
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => useCreatePolicy(), { wrapper });
      await result.current.mutateAsync({
        name: 'scoped-policy',
        description: '',
        environment: 'lower-env',
        target_mode: 'lake',
        connection_id: '00000000-0000-4000-8002-000000000001',
        sink_id: '00000000-0000-4000-8003-000000000001',
      });
      expect(qc.getQueryState(['policies'])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(['policies', 'include-archived'])?.isInvalidated).toBe(true);
      expect(
        qc.getQueryState([
          'approvals',
          'queue',
          { showAll: false, includePolicyIds: [], versionId: null },
        ])?.isInvalidated,
      ).toBe(true);
      expect(qc.getQueryState(['policies', otherPolicyId, 'versions', 1])?.isInvalidated).toBe(
        false,
      );
      expect(qc.getQueryState(['policies', targetPolicyId, 'versions', 1])?.isInvalidated).toBe(
        false,
      );
    }

    // 2. useCreatePolicyVersion invalidates both lists, target versions-list, created version, and queue,
    //    preserving other policies and earlier versions.
    {
      const qc = makeClient();
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => useCreatePolicyVersion(targetPolicyId), { wrapper });
      await result.current.mutateAsync({ tables: [] });
      expect(qc.getQueryState(['policies'])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(['policies', 'include-archived'])?.isInvalidated).toBe(true);
      expect(
        qc.getQueryState(['policies', targetPolicyId, 'versions-list', 'all', 'summary'])
          ?.isInvalidated,
      ).toBe(true);
      expect(qc.getQueryState(['policies', targetPolicyId, 'versions', 2])?.isInvalidated).toBe(
        true,
      );
      expect(
        qc.getQueryState([
          'approvals',
          'queue',
          { showAll: false, includePolicyIds: [], versionId: null },
        ])?.isInvalidated,
      ).toBe(true);
      expect(qc.getQueryState(['policies', otherPolicyId, 'versions', 1])?.isInvalidated).toBe(
        false,
      );
      expect(qc.getQueryState(['policies', targetPolicyId, 'versions', 1])?.isInvalidated).toBe(
        false,
      );
    }

    // 3. useSubmitPolicyVersion invalidates both lists, target versions-list, submitted version, and queue,
    //    preserving other policies and earlier versions.
    {
      const qc = makeClient();
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => useSubmitPolicyVersion(targetPolicyId), { wrapper });
      await result.current.mutateAsync(2);
      expect(qc.getQueryState(['policies'])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(['policies', 'include-archived'])?.isInvalidated).toBe(true);
      expect(
        qc.getQueryState(['policies', targetPolicyId, 'versions-list', 'all', 'summary'])
          ?.isInvalidated,
      ).toBe(true);
      expect(qc.getQueryState(['policies', targetPolicyId, 'versions', 2])?.isInvalidated).toBe(
        true,
      );
      expect(
        qc.getQueryState([
          'approvals',
          'queue',
          { showAll: false, includePolicyIds: [], versionId: null },
        ])?.isInvalidated,
      ).toBe(true);
      expect(qc.getQueryState(['policies', otherPolicyId, 'versions', 1])?.isInvalidated).toBe(
        false,
      );
      expect(qc.getQueryState(['policies', targetPolicyId, 'versions', 1])?.isInvalidated).toBe(
        false,
      );
    }

    // 4. usePolicyDecision invalidates both lists, target versions-list, decided version, and queue
    //    without awaiting refetches, preserving other policies and earlier versions.
    {
      const qc = makeClient();
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => usePolicyDecision(), { wrapper });
      await result.current.mutateAsync({
        policyId: targetPolicyId,
        version: 2,
        decision: 'approve',
        body: { comment: 'Looks good.' },
      });
      expect(qc.getQueryState(['policies'])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(['policies', 'include-archived'])?.isInvalidated).toBe(true);
      expect(
        qc.getQueryState(['policies', targetPolicyId, 'versions-list', 'all', 'summary'])
          ?.isInvalidated,
      ).toBe(true);
      expect(qc.getQueryState(['policies', targetPolicyId, 'versions', 2])?.isInvalidated).toBe(
        true,
      );
      expect(
        qc.getQueryState([
          'approvals',
          'queue',
          { showAll: false, includePolicyIds: [], versionId: null },
        ])?.isInvalidated,
      ).toBe(true);
      expect(qc.getQueryState(['policies', otherPolicyId, 'versions', 1])?.isInvalidated).toBe(
        false,
      );
      expect(qc.getQueryState(['policies', targetPolicyId, 'versions', 1])?.isInvalidated).toBe(
        false,
      );
    }
  });

  it('useApplySchemaChangesToDraft invalidates only exact policy list keys, target versions-list, draft version, schema-changes, and audit', async () => {
    const targetPolicyId = '00000000-0000-4000-8008-000000000911';
    const otherPolicyIds = [
      '00000000-0000-4000-8008-000000000912',
      '00000000-0000-4000-8008-000000000913',
      '00000000-0000-4000-8008-000000000914',
      '00000000-0000-4000-8008-000000000915',
    ];
    const draftVersion = 4;
    const versionsPerPolicy = 4;

    server.use(
      http.post(`${API_BASE}/schema-changes/apply-to-draft`, () =>
        HttpResponse.json({
          policy_id: targetPolicyId,
          policy_name: 'target-policy',
          base_version: 3,
          applied_schema_change_ids: ['00000000-0000-4000-8010-000000000001'],
          draft_version: {
            id: '00000000-0000-4000-8009-000000000914',
            policy_id: targetPolicyId,
            version: draftVersion,
            state: 'draft',
            author_id: '00000000-0000-4000-8001-000000000002',
            definition: { tables: [] },
            definition_hash: 'hash-v4',
            created_at: '2026-12-14T00:00:00Z',
            submitted_at: null,
            finalized_at: null,
          },
        }),
      ),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    // Seed both policy list keys, target versions-list, schema-changes, and audit.
    qc.setQueryData(['policies'], []);
    qc.setQueryData(['policies', 'include-archived'], []);
    qc.setQueryData(['policies', targetPolicyId, 'versions-list', 'all', 'summary'], []);
    qc.setQueryData(['schema-changes', 'open'], []);
    qc.setQueryData(['audit', { limit: 50 }], { entries: [] });

    // Seed P policies x V cached versions, plus privacy-summary and subset-estimate caches.
    for (const policyId of [targetPolicyId, ...otherPolicyIds]) {
      for (let v = 1; v <= versionsPerPolicy; v += 1) {
        qc.setQueryData(['policies', policyId, 'versions', v], { export_version: String(v) });
      }
      qc.setQueryData(['policies', policyId, 'privacy-summary', 'hash-1'], { coverage: 100 });
      qc.setQueryData(['policies', policyId, 'subset-estimate', 'hash-1'], { rows: 1000 });
    }

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useApplySchemaChangesToDraft(), { wrapper });

    await result.current.mutateAsync({
      policy_id: targetPolicyId,
      schema_change_ids: ['00000000-0000-4000-8010-000000000001'],
      column_overrides: [],
    });

    const invalidatedKeys = qc
      .getQueryCache()
      .getAll()
      .filter((q) => q.state.isInvalidated)
      .map((q) => q.queryKey);

    expect(invalidatedKeys).toHaveLength(6);
    expect(qc.getQueryState(['policies'])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['policies', 'include-archived'])?.isInvalidated).toBe(true);
    expect(
      qc.getQueryState(['policies', targetPolicyId, 'versions-list', 'all', 'summary'])
        ?.isInvalidated,
    ).toBe(true);
    expect(
      qc.getQueryState(['policies', targetPolicyId, 'versions', draftVersion])?.isInvalidated,
    ).toBe(true);
    expect(qc.getQueryState(['schema-changes', 'open'])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['audit', { limit: 50 }])?.isInvalidated).toBe(true);

    // Earlier target versions, privacy-summary, and subset-estimate must stay fresh.
    for (let v = 1; v < draftVersion; v += 1) {
      expect(qc.getQueryState(['policies', targetPolicyId, 'versions', v])?.isInvalidated).toBe(
        false,
      );
    }
    expect(
      qc.getQueryState(['policies', targetPolicyId, 'privacy-summary', 'hash-1'])?.isInvalidated,
    ).toBe(false);
    expect(
      qc.getQueryState(['policies', targetPolicyId, 'subset-estimate', 'hash-1'])?.isInvalidated,
    ).toBe(false);

    // Other policies' versions, privacy-summary, and subset-estimate must stay fresh.
    for (const otherPolicyId of otherPolicyIds) {
      for (let v = 1; v <= versionsPerPolicy; v += 1) {
        expect(qc.getQueryState(['policies', otherPolicyId, 'versions', v])?.isInvalidated).toBe(
          false,
        );
      }
      expect(
        qc.getQueryState(['policies', otherPolicyId, 'privacy-summary', 'hash-1'])?.isInvalidated,
      ).toBe(false);
      expect(
        qc.getQueryState(['policies', otherPolicyId, 'subset-estimate', 'hash-1'])?.isInvalidated,
      ).toBe(false);
    }
  });

  it('usePropagateTransformPreset invalidates only transform presets, exact policy lists, queue, and modified draft queries', async () => {
    const presetId = '00000000-0000-4000-8011-000000000101';
    const createdPolicyId = '00000000-0000-4000-8008-000000000921';
    const updatedPolicyId = '00000000-0000-4000-8008-000000000922';
    const skippedPolicyId = '00000000-0000-4000-8008-000000000923';
    const untouchedPolicyIds = [
      '00000000-0000-4000-8008-000000000924',
      '00000000-0000-4000-8008-000000000925',
    ];
    const allPolicyIds = [createdPolicyId, updatedPolicyId, skippedPolicyId, ...untouchedPolicyIds];
    const versionsPerPolicy = 4;

    server.use(
      http.post(`${API_BASE}/transform-presets/${presetId}/propagate`, () =>
        HttpResponse.json({
          preset_id: presetId,
          preset_name: 'email-mask',
          include_overrides: false,
          drafts_created: 1,
          drafts_updated: 1,
          total_columns_updated: 3,
          policies: [
            {
              policy_id: createdPolicyId,
              policy_name: 'created-policy',
              outcome: 'created_draft',
              version: 4,
              version_id: '00000000-0000-4000-8009-000000000921',
              updated_columns: 2,
            },
            {
              policy_id: updatedPolicyId,
              policy_name: 'updated-policy',
              outcome: 'updated_draft',
              version: 3,
              version_id: '00000000-0000-4000-8009-000000000922',
              updated_columns: 1,
            },
            {
              policy_id: skippedPolicyId,
              policy_name: 'skipped-policy',
              outcome: 'skipped',
              version: null,
              version_id: null,
              updated_columns: 0,
            },
          ],
        }),
      ),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const queueKey = [
      'approvals',
      'queue',
      { showAll: false, includePolicyIds: [], versionId: null },
    ] as const;
    const presetUsageKey = [
      'transform-presets',
      'usage',
      { include_occurrences: true, preset_id: null },
    ] as const;

    qc.setQueryData(['transform-presets'], []);
    qc.setQueryData(presetUsageKey, { presets: [] });
    qc.setQueryData(['policies'], []);
    qc.setQueryData(['policies', 'include-archived'], []);
    qc.setQueryData(queueKey, []);

    for (const policyId of allPolicyIds) {
      qc.setQueryData(['policies', policyId, 'versions-list', 'all', 'summary'], []);
      for (let v = 1; v <= versionsPerPolicy; v += 1) {
        qc.setQueryData(['policies', policyId, 'versions', v], { export_version: String(v) });
      }
      qc.setQueryData(['policies', policyId, 'privacy-summary', 'hash-1'], { coverage: 100 });
      qc.setQueryData(['policies', policyId, 'subset-estimate', 'hash-1'], { rows: 1000 });
    }

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => usePropagateTransformPreset(), { wrapper });

    await result.current.mutateAsync({
      id: presetId,
      body: {
        policy_ids: [createdPolicyId, updatedPolicyId, skippedPolicyId],
        include_overrides: false,
      },
    });

    const invalidatedKeys = qc
      .getQueryCache()
      .getAll()
      .filter((q) => q.state.isInvalidated)
      .map((q) => q.queryKey);

    expect(invalidatedKeys).toHaveLength(9);
    expect(qc.getQueryState(['transform-presets'])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(presetUsageKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['policies'])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['policies', 'include-archived'])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(queueKey)?.isInvalidated).toBe(true);

    // Modified policies invalidate their versions-list and exact draft version only.
    expect(
      qc.getQueryState(['policies', createdPolicyId, 'versions-list', 'all', 'summary'])
        ?.isInvalidated,
    ).toBe(true);
    expect(qc.getQueryState(['policies', createdPolicyId, 'versions', 4])?.isInvalidated).toBe(
      true,
    );
    expect(
      qc.getQueryState(['policies', updatedPolicyId, 'versions-list', 'all', 'summary'])
        ?.isInvalidated,
    ).toBe(true);
    expect(qc.getQueryState(['policies', updatedPolicyId, 'versions', 3])?.isInvalidated).toBe(
      true,
    );

    // Older/other versions, privacy-summary, and subset-estimate on modified policies stay fresh.
    for (const v of [1, 2, 3]) {
      expect(qc.getQueryState(['policies', createdPolicyId, 'versions', v])?.isInvalidated).toBe(
        false,
      );
    }
    for (const v of [1, 2, 4]) {
      expect(qc.getQueryState(['policies', updatedPolicyId, 'versions', v])?.isInvalidated).toBe(
        false,
      );
    }
    for (const modifiedId of [createdPolicyId, updatedPolicyId]) {
      expect(
        qc.getQueryState(['policies', modifiedId, 'privacy-summary', 'hash-1'])?.isInvalidated,
      ).toBe(false);
      expect(
        qc.getQueryState(['policies', modifiedId, 'subset-estimate', 'hash-1'])?.isInvalidated,
      ).toBe(false);
    }

    // Skipped and untouched policies stay completely fresh.
    for (const untouchedId of [skippedPolicyId, ...untouchedPolicyIds]) {
      expect(
        qc.getQueryState(['policies', untouchedId, 'versions-list', 'all', 'summary'])
          ?.isInvalidated,
      ).toBe(false);
      for (let v = 1; v <= versionsPerPolicy; v += 1) {
        expect(qc.getQueryState(['policies', untouchedId, 'versions', v])?.isInvalidated).toBe(
          false,
        );
      }
      expect(
        qc.getQueryState(['policies', untouchedId, 'privacy-summary', 'hash-1'])?.isInvalidated,
      ).toBe(false);
      expect(
        qc.getQueryState(['policies', untouchedId, 'subset-estimate', 'hash-1'])?.isInvalidated,
      ).toBe(false);
    }
  });

  it('usePropagateTransformPreset skips policy and queue invalidation when all policies are skipped', async () => {
    const presetId = '00000000-0000-4000-8011-000000000102';
    const policyId = '00000000-0000-4000-8008-000000000931';

    server.use(
      http.post(`${API_BASE}/transform-presets/${presetId}/propagate`, () =>
        HttpResponse.json({
          preset_id: presetId,
          preset_name: 'email-mask',
          include_overrides: false,
          drafts_created: 0,
          drafts_updated: 0,
          total_columns_updated: 0,
          policies: [
            {
              policy_id: policyId,
              policy_name: 'skipped-policy',
              outcome: 'skipped',
              version: null,
              version_id: null,
              updated_columns: 0,
            },
          ],
        }),
      ),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const queueKey = [
      'approvals',
      'queue',
      { showAll: false, includePolicyIds: [], versionId: null },
    ] as const;
    const presetUsageKey = [
      'transform-presets',
      'usage',
      { include_occurrences: true, preset_id: null },
    ] as const;

    qc.setQueryData(['transform-presets'], []);
    qc.setQueryData(presetUsageKey, { presets: [] });
    qc.setQueryData(['policies'], []);
    qc.setQueryData(['policies', 'include-archived'], []);
    qc.setQueryData(queueKey, []);
    qc.setQueryData(['policies', policyId, 'versions-list', 'all', 'summary'], []);
    qc.setQueryData(['policies', policyId, 'versions', 1], { export_version: '1' });

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => usePropagateTransformPreset(), { wrapper });

    await result.current.mutateAsync({
      id: presetId,
      body: { policy_ids: [policyId], include_overrides: false },
    });

    const invalidatedKeys = qc
      .getQueryCache()
      .getAll()
      .filter((q) => q.state.isInvalidated)
      .map((q) => q.queryKey);

    expect(invalidatedKeys).toHaveLength(2);
    expect(qc.getQueryState(['transform-presets'])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(presetUsageKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['policies'])?.isInvalidated).toBe(false);
    expect(qc.getQueryState(['policies', 'include-archived'])?.isInvalidated).toBe(false);
    expect(qc.getQueryState(queueKey)?.isInvalidated).toBe(false);
    expect(
      qc.getQueryState(['policies', policyId, 'versions-list', 'all', 'summary'])?.isInvalidated,
    ).toBe(false);
    expect(qc.getQueryState(['policies', policyId, 'versions', 1])?.isInvalidated).toBe(false);
  });

  it('usePropagateTransformPreset refreshes versions-list safely when modified policy version is null', async () => {
    const presetId = '00000000-0000-4000-8011-000000000103';
    const policyId = '00000000-0000-4000-8008-000000000941';

    server.use(
      http.post(`${API_BASE}/transform-presets/${presetId}/propagate`, () =>
        HttpResponse.json({
          preset_id: presetId,
          preset_name: 'email-mask',
          include_overrides: false,
          drafts_created: 0,
          drafts_updated: 1,
          total_columns_updated: 1,
          policies: [
            {
              policy_id: policyId,
              policy_name: 'null-version-policy',
              outcome: 'updated_draft',
              version: null,
              version_id: null,
              updated_columns: 1,
            },
          ],
        }),
      ),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const queueKey = [
      'approvals',
      'queue',
      { showAll: false, includePolicyIds: [], versionId: null },
    ] as const;
    const presetUsageKey = [
      'transform-presets',
      'usage',
      { include_occurrences: true, preset_id: null },
    ] as const;

    qc.setQueryData(['transform-presets'], []);
    qc.setQueryData(presetUsageKey, { presets: [] });
    qc.setQueryData(['policies'], []);
    qc.setQueryData(['policies', 'include-archived'], []);
    qc.setQueryData(queueKey, []);
    qc.setQueryData(['policies', policyId, 'versions-list', 'all', 'summary'], []);
    qc.setQueryData(['policies', policyId, 'versions', 1], { export_version: '1' });

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => usePropagateTransformPreset(), { wrapper });

    await result.current.mutateAsync({
      id: presetId,
      body: { policy_ids: [policyId], include_overrides: false },
    });

    const invalidatedKeys = qc
      .getQueryCache()
      .getAll()
      .filter((q) => q.state.isInvalidated)
      .map((q) => q.queryKey);

    expect(invalidatedKeys).toHaveLength(6);
    expect(qc.getQueryState(['transform-presets'])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(presetUsageKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['policies'])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['policies', 'include-archived'])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(queueKey)?.isInvalidated).toBe(true);
    expect(
      qc.getQueryState(['policies', policyId, 'versions-list', 'all', 'summary'])?.isInvalidated,
    ).toBe(true);
    expect(qc.getQueryState(['policies', policyId, 'versions', 1])?.isInvalidated).toBe(false);
  });

  it('MSW GET /runs honors include_partitions=false and default hydration with accurate counts', async () => {
    const { accessToken } = issueMockSession('riley.operator');
    setBearerToken(accessToken);
    try {
      const started = await apiCall('post', '/pipelines/{id}/runs', {
        path: { id: PIPELINE_CLINICAL },
        body: { partition_count: 4 },
      });
      expect(started.partitions).toHaveLength(4);
      expect(started.partitions_total).toBe(4);
      expect(started.partitions_completed).toBe(0);

      const slim = await apiCall('get', '/runs', {
        query: { pipeline_id: PIPELINE_CLINICAL, include_partitions: false },
      });
      expect(slim.total).toBeGreaterThanOrEqual(1);
      expect(slim.limit).toBe(50);
      expect(slim.offset).toBe(0);
      expect(slim.has_more).toBe(false);
      const slimRun = slim.runs.find((r) => r.id === started.id);
      expect(slimRun).toBeDefined();
      expect(slimRun?.partitions).toEqual([]);
      expect(slimRun?.partitions_total).toBe(4);
      expect(slimRun?.partitions_completed).toBe(0);

      const defaultList = await apiCall('get', '/runs', {
        query: { pipeline_id: PIPELINE_CLINICAL },
      });
      const defaultRun = defaultList.runs.find((r) => r.id === started.id);
      expect(defaultRun?.partitions).toHaveLength(4);
      expect(defaultRun?.partitions_total).toBe(4);
      expect(defaultRun?.partitions_completed).toBe(0);

      const explicitTrue = await apiCall('get', '/runs', {
        query: { pipeline_id: PIPELINE_CLINICAL, include_partitions: true },
      });
      const trueRun = explicitTrue.runs.find((r) => r.id === started.id);
      expect(trueRun?.partitions).toHaveLength(4);
      expect(trueRun?.partitions_total).toBe(4);
      expect(trueRun?.partitions_completed).toBe(0);

      const futureFiltered = await apiCall('get', '/runs', {
        query: { from: '2099-01-01T00:00:00Z' },
      });
      expect(futureFiltered.runs).toEqual([]);
      expect(futureFiltered.total).toBe(0);
      expect(futureFiltered.has_more).toBe(false);

      await expect(
        apiCall('get', '/runs', {
          query: { from: '2026-12-15T00:00:00Z', to: '2026-12-01T00:00:00Z' },
        }),
      ).rejects.toThrow(/from/);

      const shortPrefix = started.id.slice(0, 8);
      const byRunLabel = await apiCall('get', '/runs', {
        query: { q: `  RUN-${shortPrefix.toUpperCase()}  `, limit: 50, offset: 0 },
      });
      expect(byRunLabel.total).toBeGreaterThanOrEqual(1);
      expect(byRunLabel.runs.some((r) => r.id === started.id)).toBe(true);
      expect(byRunLabel.runs.every((r) => r.id.toLowerCase().includes(shortPrefix))).toBe(true);

      const noMatch = await apiCall('get', '/runs', {
        query: { q: 'run-zzzzzzzz', limit: 50, offset: 0 },
      });
      expect(noMatch.runs).toEqual([]);
      expect(noMatch.total).toBe(0);
      expect(noMatch.has_more).toBe(false);
    } finally {
      setBearerToken(null);
    }
  });
});

describe('usePolicyPrivacySummary', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeSummaryResponse(
    policyId: string,
    atRiskColumns: number,
  ): PolicyPrivacySummaryResponse {
    return {
      policy_id: policyId,
      snapshot_id: '00000000-0000-4000-8004-000000000001',
      environment: 'lower-env',
      total_columns: 10,
      at_risk_columns: atRiskColumns,
      protected_columns: 10 - atRiskColumns,
      not_sensitive_columns: 0,
      at_risk_pct: atRiskColumns * 10,
      protected_pct: (10 - atRiskColumns) * 10,
      not_sensitive_pct: 0,
      total_recommendations: atRiskColumns,
      tables: [],
      columns: [],
      recommendation_groups: [],
      similar_column_groups: [],
    };
  }

  it('uses a memoized fixed-length hash as queryKey without JSON.stringify on rerenders', async () => {
    const policyId = '00000000-0000-4000-8008-000000000099';
    server.use(
      http.post(`${API_BASE}/policies/${policyId}/privacy-summary`, () =>
        HttpResponse.json(makeSummaryResponse(policyId, 2)),
      ),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const body: PolicyPrivacySummaryRequest = {
      snapshot_id: '00000000-0000-4000-8004-000000000001',
      definition: {
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [{ column: 'email', action: 'keep', classification: 'pii' }],
          },
        ],
      },
    };

    const hashSpy = vi.spyOn(privacySummaryLib, 'hashPolicyPrivacySummaryRequest');
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      const { result, rerender } = renderHook(
        ({ req }: { req: PolicyPrivacySummaryRequest }) => usePolicyPrivacySummary(policyId, req),
        { initialProps: { req: body }, wrapper },
      );

      await waitFor(() => expect(result.current.data?.at_risk_columns).toBe(2));
      expect(hashSpy).toHaveBeenCalledTimes(1);

      // Query cache key stores a fixed 32-char hex digest, never the serialized JSON body.
      const queries = queryClient.getQueryCache().getAll();
      expect(queries).toHaveLength(1);
      const key = queries[0]!.queryKey;
      expect(key[0]).toBe('policies');
      expect(key[1]).toBe(policyId);
      expect(key[2]).toBe('privacy-summary');
      expect(typeof key[3]).toBe('string');
      expect(key[3]).toMatch(/^[0-9a-f]{32}$/);
      expect(String(key[3])).not.toContain('Patients');

      // Rerendering with the same body reference runs zero additional hash calls
      // and never calls JSON.stringify on the request body or PolicyDefinition.
      stringifySpy.mockClear();
      hashSpy.mockClear();
      rerender({ req: body });
      rerender({ req: body });
      expect(hashSpy).toHaveBeenCalledTimes(0);
      const bodyStringifyCalls = stringifySpy.mock.calls.filter(
        ([arg]) =>
          arg === body ||
          (typeof arg === 'object' && arg !== null && ('definition' in arg || 'tables' in arg)),
      );
      expect(bodyStringifyCalls).toHaveLength(0);
    } finally {
      hashSpy.mockRestore();
      stringifySpy.mockRestore();
    }
  });

  it('retains previous data while refetching, forwards AbortSignal, and evicts stale entries after gcTime', async () => {
    vi.useFakeTimers();
    const policyId = '00000000-0000-4000-8008-000000000100';
    let requestIndex = 0;
    let abortedCount = 0;

    server.use(
      http.post(`${API_BASE}/policies/${policyId}/privacy-summary`, async ({ request }) => {
        requestIndex += 1;
        const current = requestIndex;
        if (current === 1) {
          return HttpResponse.json(makeSummaryResponse(policyId, 3));
        }
        // Keep request #2 pending until aborted or resolved so we can observe keepPreviousData + abort.
        if (current === 2) {
          return await new Promise<Response>((resolve) => {
            request.signal.addEventListener('abort', () => {
              abortedCount += 1;
              resolve(new HttpResponse(null, { status: 499 }));
            });
          });
        }
        return HttpResponse.json(makeSummaryResponse(policyId, 1));
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const req1: PolicyPrivacySummaryRequest = {
      definition: {
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [{ column: 'email', action: 'keep', classification: 'pii' }],
          },
        ],
      },
    };
    const req2: PolicyPrivacySummaryRequest = {
      definition: {
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [{ column: 'email', action: 'redact', classification: 'pii' }],
          },
        ],
      },
    };
    const req3: PolicyPrivacySummaryRequest = {
      definition: {
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [{ column: 'email', action: 'fake', classification: 'pii' }],
          },
        ],
      },
    };

    const { result, rerender, unmount } = renderHook(
      ({ req }: { req: PolicyPrivacySummaryRequest }) => usePolicyPrivacySummary(policyId, req),
      { initialProps: { req: req1 }, wrapper },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.data?.at_risk_columns).toBe(3);

    // Switch to req2 (hangs in-flight): previous data (3) stays visible via keepPreviousData.
    rerender({ req: req2 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.data?.at_risk_columns).toBe(3);

    // Supersede req2 with req3: req3 resolves to 1 and previous entries become inactive.
    rerender({ req: req3 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.data?.at_risk_columns).toBe(1);
    expect(queryClient.getQueryCache().getAll().length).toBeGreaterThanOrEqual(2);

    // Unmount and advance past PRIVACY_SUMMARY_GC_TIME_MS: all stale entries evict and pending request aborts.
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PRIVACY_SUMMARY_GC_TIME_MS + 100);
    });
    expect(abortedCount).toBeGreaterThanOrEqual(1);
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
  });
});

describe('bounded gcTime and keepPreviousData for search hooks', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('retains previous rows in useRunLogs during filter refreshes and evicts filtered cache entries after SEARCH_QUERY_GC_TIME_MS', async () => {
    vi.useFakeTimers();
    const runId = '00000000-0000-4000-800c-000000000888';
    let resolveFiltered: (() => void) | null = null;

    server.use(
      http.get(`${API_BASE}/runs/${runId}/logs`, async ({ request }) => {
        const q = new URL(request.url).searchParams.get('q') ?? '';
        if (q === 'timeout') {
          await new Promise<void>((resolve) => {
            resolveFiltered = resolve;
          });
          return HttpResponse.json({
            run_id: runId,
            entries: [
              {
                seq: 2,
                timestamp: '2026-12-13T00:01:00Z',
                level: 'warn',
                partition_id: 'dbo.Patients#0',
                attempt: 1,
                message: 'Transient sink timeout',
              },
            ],
            total_retained: 2,
            total_matching: 1,
            dropped_count: 0,
            truncated: false,
            next_cursor: null,
            available_partitions: ['dbo.Patients#0'],
            available_attempts: [1],
          });
        }
        return HttpResponse.json({
          run_id: runId,
          entries: [
            {
              seq: 1,
              timestamp: '2026-12-13T00:00:00Z',
              level: 'info',
              partition_id: 'dbo.Patients#0',
              attempt: 1,
              message: 'Initial log line',
            },
          ],
          total_retained: 2,
          total_matching: 2,
          dropped_count: 0,
          truncated: false,
          next_cursor: null,
          available_partitions: ['dbo.Patients#0'],
          available_attempts: [1],
        });
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <RealtimeConnectionContext
          value={{ connectionState: 'connected', transportKind: 'direct-ws' }}
        >
          {children}
        </RealtimeConnectionContext>
      </QueryClientProvider>
    );

    const { result, rerender, unmount } = renderHook(
      ({ q }: { q?: string }) => useRunLogs(runId, { q, limit: 200 }, true, false),
      { initialProps: { q: undefined as string | undefined }, wrapper },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.data?.entries[0]?.message).toBe('Initial log line');

    // Switch to filtered query while response is pending: previous rows stay visible.
    rerender({ q: 'timeout' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.isPlaceholderData).toBe(true);
    expect(result.current.data?.entries[0]?.message).toBe('Initial log line');

    resolveFiltered!();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.isPlaceholderData).toBe(false);
    expect(result.current.data?.entries[0]?.message).toBe('Transient sink timeout');

    // Unmount and advance past SEARCH_QUERY_GC_TIME_MS: filtered entry evicts while unfiltered retains default gcTime.
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SEARCH_QUERY_GC_TIME_MS + 100);
    });
    const remainingKeys = queryClient
      .getQueryCache()
      .getAll()
      .map((q) => q.queryKey);
    expect(remainingKeys).toHaveLength(1);
    expect(remainingKeys[0]).toEqual(['runs', runId, 'logs', { q: undefined, limit: 200 }]);
  });

  it('retains previous rows in useAuditLog for text-filter changes, clears for offset pagination, and evicts filtered entries after SEARCH_QUERY_GC_TIME_MS', async () => {
    vi.useFakeTimers();
    let resolveFiltered: (() => void) | null = null;
    let resolvePage2: (() => void) | null = null;

    const makeAuditPage = (action: string, offset: number) => ({
      chain_valid: true,
      pqc_verified: true,
      entries: [
        {
          id: `audit-${action}-${offset}`,
          seq: offset + 1,
          actor_id: null,
          actor_role: 'admin',
          action,
          resource_kind: 'policy',
          resource_id: 'pol-1',
          metadata: {},
          prev_hash: '0'.repeat(64),
          entry_hash: 'a'.repeat(64),
          pqc_key_id: null,
          pqc_algorithm: null,
          pqc_signature_b64: null,
          occurred_at: '2026-12-13T00:00:00Z',
        },
      ],
      total: 150,
      limit: 100,
      offset,
      has_more: offset === 0,
    });

    server.use(
      http.get(`${API_BASE}/audit`, async ({ request }) => {
        const url = new URL(request.url);
        const action = url.searchParams.get('action');
        const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
        if (action === 'policy.') {
          await new Promise<void>((resolve) => {
            resolveFiltered = resolve;
          });
          return HttpResponse.json(makeAuditPage('policy.approve', 0));
        }
        if (offset === 100) {
          await new Promise<void>((resolve) => {
            resolvePage2 = resolve;
          });
          return HttpResponse.json(makeAuditPage('auth.login', 100));
        }
        return HttpResponse.json(makeAuditPage('initial.event', 0));
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result, rerender, unmount } = renderHook(
      ({ action, offset }: { action?: string; offset: number }) =>
        useAuditLog(true, { limit: 100, offset, order: 'desc', action }),
      { initialProps: { action: undefined as string | undefined, offset: 0 }, wrapper },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.data?.entries[0]?.action).toBe('initial.event');

    // Text filter change keeps previous rows visible while fetching.
    rerender({ action: 'policy.', offset: 0 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.isPlaceholderData).toBe(true);
    expect(result.current.data?.entries[0]?.action).toBe('initial.event');

    resolveFiltered!();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.isPlaceholderData).toBe(false);
    expect(result.current.data?.entries[0]?.action).toBe('policy.approve');

    // Reset back to unfiltered page 1, then paginate to offset 100: must clear data so loading indicator shows.
    rerender({ action: undefined, offset: 0 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    rerender({ action: undefined, offset: 100 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.isLoading).toBe(true);
    expect(result.current.data).toBeUndefined();

    resolvePage2!();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.data?.entries[0]?.action).toBe('auth.login');

    // Unmount and advance past SEARCH_QUERY_GC_TIME_MS: filtered audit query evicts.
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SEARCH_QUERY_GC_TIME_MS + 100);
    });
    const remaining = queryClient.getQueryCache().getAll();
    const hasFilteredAuditEntry = remaining.some((q) => {
      const params = q.queryKey[1];
      return typeof params === 'object' && params !== null && 'action' in params;
    });
    expect(hasFilteredAuditEntry).toBe(false);
  });

  it('evicts inactive filtered usePipelines cache entries after SEARCH_QUERY_GC_TIME_MS', async () => {
    vi.useFakeTimers();

    server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const initialProps: { q?: string } = { q: 'claims' };
    const { rerender, unmount } = renderHook(
      ({ q }: { q?: string }) => usePipelines({ enabled: true, q }),
      { initialProps, wrapper },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(queryClient.getQueryCache().getAll()).toHaveLength(1);

    rerender({ q: undefined });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(queryClient.getQueryCache().getAll()).toHaveLength(2);

    // Filtered entry becomes inactive and evicts after SEARCH_QUERY_GC_TIME_MS; unfiltered entry remains.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SEARCH_QUERY_GC_TIME_MS + 100);
    });
    const remainingKeys = queryClient
      .getQueryCache()
      .getAll()
      .map((q) => q.queryKey);
    expect(remainingKeys).toEqual([['pipelines']]);
    unmount();
  });
});

describe('usePolicyVersionSummaries', () => {
  afterEach(() => {
    setBearerToken(null);
  });

  it('requests include_definition=false and returns metadata-only version summaries', async () => {
    const { accessToken } = issueMockSession('alex.steward');
    setBearerToken(accessToken);
    const policyId = POLICY_CLINICAL;
    const requestedUrls: string[] = [];

    const onRequestStart = ({ request }: { request: Request }) => {
      if (request.url.includes(`/policies/${policyId}/versions`)) {
        requestedUrls.push(request.url);
      }
    };
    server.events.on('request:start', onRequestStart);

    try {
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );

      const { result: summaryResult } = renderHook(() => usePolicyVersionSummaries(policyId), {
        wrapper,
      });
      await waitFor(() => expect(summaryResult.current.isSuccess).toBe(true));
      expect(summaryResult.current.data?.length).toBeGreaterThan(0);
      for (const item of summaryResult.current.data ?? []) {
        expect('definition' in item).toBe(false);
        expect(item.definition).toBeUndefined();
        expect(item.definition_hash).toBeTruthy();
      }
      expect(requestedUrls.some((url) => url.includes('include_definition=false'))).toBe(true);
    } finally {
      server.events.removeListener('request:start', onRequestStart);
    }
  });
});

describe('useProbeJob bounded error-aware polling', () => {
  beforeEach(() => {
    setProbePollIntervalMs(40);
    setProbePollTimeoutMs(DEFAULT_PROBE_POLL_TIMEOUT_MS);
  });

  afterEach(() => {
    setProbePollIntervalMs(DEFAULT_PROBE_POLL_INTERVAL_MS);
    setProbePollTimeoutMs(DEFAULT_PROBE_POLL_TIMEOUT_MS);
  });

  it('stops polling immediately after a single request on 404 and 403 responses', async () => {
    for (const status of [404, 403] as const) {
      const jobId = `00000000-0000-4000-8099-000000000${status}`;
      let requestCount = 0;

      server.use(
        http.get(`${API_BASE}/probe-jobs/${jobId}`, () => {
          requestCount += 1;
          return HttpResponse.json(
            {
              error: {
                code: status === 404 ? 'not_found' : 'forbidden',
                message: status === 404 ? 'Probe job not found' : 'Forbidden',
              },
            },
            { status },
          );
        }),
      );

      const qc = new QueryClient();
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );

      const { result, unmount } = renderHook(() => useProbeJob(jobId), { wrapper });
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(requestCount).toBe(1);

      await new Promise((r) => setTimeout(r, 150));
      expect(requestCount).toBe(1);
      unmount();
    }
  });

  it('stops polling after bounded retries exhaust on 500 and network errors', async () => {
    for (const mode of ['500', 'network'] as const) {
      const jobId =
        mode === '500'
          ? '00000000-0000-4000-8099-000000000500'
          : '00000000-0000-4000-8099-000000000999';
      let requestCount = 0;

      server.use(
        http.get(`${API_BASE}/probe-jobs/${jobId}`, () => {
          requestCount += 1;
          if (mode === 'network') {
            return HttpResponse.error();
          }
          return HttpResponse.json(
            { error: { code: 'internal', message: 'Upstream failure' } },
            { status: 500 },
          );
        }),
      );

      const qc = new QueryClient();
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );

      const { result, unmount } = renderHook(() => useProbeJob(jobId), { wrapper });
      await waitFor(() => expect(result.current.isError).toBe(true));
      // 1 initial attempt + MAX_QUERY_RETRIES (2) = 3 attempts total.
      expect(requestCount).toBe(3);

      await new Promise((r) => setTimeout(r, 180));
      expect(requestCount).toBe(3);
      unmount();
    }
  });

  it('enforces a wall-clock timeout for stalled pending/leased jobs and resumes on manual refetch', async () => {
    setProbePollIntervalMs(30);
    setProbePollTimeoutMs(90);

    const jobId = '00000000-0000-4000-8099-000000000777';
    let requestCount = 0;
    let completeNow = false;

    server.use(
      http.get(`${API_BASE}/probe-jobs/${jobId}`, () => {
        requestCount += 1;
        if (completeNow) {
          return HttpResponse.json({
            id: jobId,
            target_kind: 'connection',
            connector_kind: 'postgres',
            status: 'completed',
            lease_owner: 'worker-01',
            steps: [],
            result: {
              ok: true,
              status: 'pass',
              total_latency_ms: 42,
              job_id: jobId,
              worker_id: 'worker-01',
              steps: [
                { name: 'Config Validation', status: 'pass', message: 'Valid', latency_ms: 4 },
              ],
            },
            created_at: '2026-12-21T00:00:00Z',
            finished_at: '2026-12-21T00:00:02Z',
          });
        }
        return HttpResponse.json({
          id: jobId,
          target_kind: 'connection',
          connector_kind: 'postgres',
          status: 'leased',
          lease_owner: 'worker-01',
          steps: [{ name: 'Config Validation', status: 'pass', message: 'Valid', latency_ms: 4 }],
          created_at: '2026-12-21T00:00:00Z',
        });
      }),
    );

    const qc = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const { result, unmount } = renderHook(() => useProbeJob(jobId), { wrapper });
    await waitFor(() => expect(result.current.isTimedOut).toBe(true));

    const countAtTimeout = requestCount;
    await new Promise((r) => setTimeout(r, 120));
    expect(requestCount).toBe(countAtTimeout);

    completeNow = true;
    await act(async () => {
      await result.current.refetch();
    });

    await waitFor(() => expect(result.current.data?.status).toBe('completed'));
    expect(result.current.isTimedOut).toBe(false);
    unmount();
  });
});

describe('usePolicySubsetEstimate', () => {
  it('posts draft subsetting definitions to /policies/{id}/subset-estimate and returns server estimates', async () => {
    let seenBody: unknown = null;
    server.use(
      http.post(`${API_BASE}/policies/${POLICY_CLINICAL}/subset-estimate`, async ({ request }) => {
        seenBody = await request.json();
        return HttpResponse.json({
          policy_id: POLICY_CLINICAL,
          snapshot_id: '00000000-0000-4000-8003-000000000001',
          provenance: 'catalog_heuristic',
          calibrated_run_id: null,
          subsetting_enabled: true,
          wave_count: 1,
          tables_with_missing_stats: 0,
          total_source_rows: 1000,
          total_estimated_output_rows: 100,
          total_source_bytes: 10000,
          total_estimated_output_bytes: 1000,
          row_reduction_pct: 90,
          byte_reduction_pct: 90,
          caveats: [],
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              table_ref: 'dbo.Patients',
              wave_index: 0,
              mode: 'de_identify',
              role: 'root',
              source_rows: 1000,
              estimated_output_rows: 100,
              source_bytes: 10000,
              estimated_output_bytes: 1000,
              row_retention_pct: 10,
              calibrated: false,
            },
          ],
        });
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(
      () =>
        usePolicySubsetEstimate(POLICY_CLINICAL, {
          snapshot_id: '00000000-0000-4000-8003-000000000001',
          definition: {
            tables: [
              {
                schema_name: 'dbo',
                table_name: 'Patients',
                mode: 'de_identify',
                columns: [],
                rows: [],
              },
            ],
            subsetting: {
              targets: [
                {
                  target_schema: 'dbo',
                  target_table: 'Patients',
                  sample_percent: 10,
                  root_predicate: null,
                },
              ],
              seed_ref: 'seed-1',
              lookup_mode: 'full',
              cycle_break_edges: [],
            },
          },
        }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.provenance).toBe('catalog_heuristic');
    expect(result.current.data?.total_estimated_output_rows).toBe(100);
    expect(seenBody).toMatchObject({
      snapshot_id: '00000000-0000-4000-8003-000000000001',
    });
  });
});

describe('Sample dataset mutation cache synchronization', () => {
  it('useSeedSampleDataset invalidates governance readiness and snapshot queries', async () => {
    server.use(
      http.post(`${API_BASE}/onboarding/sample-dataset`, () =>
        HttpResponse.json({
          created: true,
          connection: {
            id: '5a000000-0000-4000-8000-000000000001',
            name: 'sample-clinical-bak',
            kind: 'mssql-bak',
            config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
            secret_id: null,
            created_at: '2026-12-01T00:00:00Z',
            latest_snapshot_id: '5a000000-0000-4000-8000-000000000003',
            is_sample: true,
          },
          sink: {
            id: '5a000000-0000-4000-8000-000000000002',
            name: 'sample-clickhouse-sandbox',
            kind: 'clickhouse',
            object_store_url: null,
            config: { endpoint: 'http://clickhouse.synthetic.example:8123' },
            secret_id: null,
            created_at: '2026-12-01T00:00:00Z',
            is_sample: true,
          },
          snapshot: {
            id: '5a000000-0000-4000-8000-000000000003',
            connection_id: '5a000000-0000-4000-8000-000000000001',
            snapshot_key: 'ClinicalDW_full_20261201.bak',
            database_name: 'ClinicalDW',
            discovered_at: '2026-12-01T00:00:00Z',
            is_sample: true,
          },
          tables_count: 4,
          suggestions_count: 5,
        }),
      ),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => useSeedSampleDataset(), { wrapper });
    await result.current.mutateAsync();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sinks'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['snapshots'] });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['governance', 'readiness'],
      exact: true,
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['audit'] });
  });

  it('useDeleteSampleDataset invalidates governance readiness, policies, pipelines, and removes cached snapshot queries', async () => {
    const receivedCascadeParams: (string | null)[] = [];
    server.use(
      http.delete(`${API_BASE}/onboarding/sample-dataset`, ({ request }) => {
        const url = new URL(request.url);
        receivedCascadeParams.push(url.searchParams.get('cascade'));
        return HttpResponse.json({
          deleted: true,
          connections_deleted: 1,
          sinks_deleted: 1,
          snapshots_deleted: 1,
          suggestions_deleted: 5,
          policies_deleted: url.searchParams.get('cascade') === 'true' ? 1 : 0,
          pipelines_deleted: url.searchParams.get('cascade') === 'true' ? 1 : 0,
        });
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const sampleSnapshotId = '5a000000-0000-4000-8000-000000000003';
    queryClient.setQueryData(['snapshots', sampleSnapshotId, 'catalog'], {
      snapshot_id: sampleSnapshotId,
      tables: [],
    });
    queryClient.setQueryData(
      ['snapshots', sampleSnapshotId, 'classifications'],
      [{ id: 'sug-sample-1' }],
    );

    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const removeSpy = vi.spyOn(queryClient, 'removeQueries');
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => useDeleteSampleDataset(), { wrapper });
    await result.current.mutateAsync({ cascade: true });

    expect(receivedCascadeParams).toEqual(['true']);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sinks'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['snapshots'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['policies'], exact: true });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['policies', 'include-archived'],
      exact: true,
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['approvals', 'queue'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['pipelines'] });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['governance', 'readiness'],
      exact: true,
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['audit'] });
    expect(removeSpy).toHaveBeenCalledWith({ queryKey: ['snapshots'] });
    expect(queryClient.getQueryData(['snapshots', sampleSnapshotId, 'catalog'])).toBeUndefined();
    expect(
      queryClient.getQueryData(['snapshots', sampleSnapshotId, 'classifications']),
    ).toBeUndefined();
  });
});

describe('key mutation cache invalidation', () => {
  it('invalidates keys, connections credential-keys, and audit on create, update, delete, and rotate', async () => {
    const secretId = '00000000-0000-4000-8014-000000000901';
    const secretResponse = {
      id: secretId,
      name: 'connector-cred',
      purpose: 'connection_credential',
      kek_id: 'kek-primary-2026',
      algorithm: 'AES-256-GCM',
      version: 1,
      created_by: '00000000-0000-4000-8001-000000000001',
      created_at: '2026-12-23T00:00:00Z',
      rotated_at: null,
      used_by: [],
    };

    server.use(
      http.post(`${API_BASE}/keys`, () => HttpResponse.json(secretResponse, { status: 201 })),
      http.patch(`${API_BASE}/keys/${secretId}`, () =>
        HttpResponse.json({ ...secretResponse, name: 'connector-cred-renamed' }),
      ),
      http.post(`${API_BASE}/keys/${secretId}/rotate`, () =>
        HttpResponse.json({ ...secretResponse, version: 2 }),
      ),
      http.delete(`${API_BASE}/keys/${secretId}`, () => HttpResponse.json({ deleted: true })),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const expectKeyInvalidations = () => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['keys'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections', 'credential-keys'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['audit'] });
    };

    const createHook = renderHook(() => useCreateKey(), { wrapper });
    await createHook.result.current.mutateAsync({
      name: 'connector-cred',
      purpose: 'connection_credential',
      kek_id: 'kek-primary-2026',
    });
    expectKeyInvalidations();

    invalidateSpy.mockClear();
    const updateHook = renderHook(() => useUpdateKey(), { wrapper });
    await updateHook.result.current.mutateAsync({
      secretId,
      body: { name: 'connector-cred-renamed', reason: 'Rename connector credential' },
    });
    expectKeyInvalidations();

    invalidateSpy.mockClear();
    const rotateHook = renderHook(() => useRotateKey(), { wrapper });
    await rotateHook.result.current.mutateAsync({
      secretId,
      body: { kek_id: 'kek-primary-2026', reason: 'Scheduled rotation' },
    });
    expectKeyInvalidations();

    invalidateSpy.mockClear();
    const deleteHook = renderHook(() => useDeleteKey(), { wrapper });
    await deleteHook.result.current.mutateAsync(secretId);
    expectKeyInvalidations();
  });
});

describe('pre-save notification test mutations', () => {
  it('useTestWorkspaceSmtpSettings posts draft SMTP payload without invalidating notification caches', async () => {
    const receivedBodies: unknown[] = [];
    server.use(
      http.post(`${API_BASE}/notifications/smtp/test`, async ({ request }) => {
        receivedBodies.push(await request.json());
        return HttpResponse.json({
          status: 'delivered',
          mode: 'test_email',
          tls_mode: 'starttls',
          authenticated: true,
          smtp_status: 250,
          latency_ms: 42,
          detail: 'Test email accepted by smtp.draft.example.com:587',
          response_snippet: null,
          tested_at: '2026-12-25T00:00:00Z',
        });
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    queryClient.setQueryData(['notifications', 'smtp'], { configured: true });
    queryClient.setQueryData(['notifications', 'channels'], []);
    queryClient.setQueryData(['notifications', 'deliveries'], []);
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => useTestWorkspaceSmtpSettings(), { wrapper });
    const response = await result.current.mutateAsync({
      host: 'smtp.draft.example.com',
      port: 587,
      tls_mode: 'starttls',
      from_address: 'alerts@unbak.example.com',
      username: 'alerts-relay',
      secret_id: null,
      test_recipient: 'ops@example.com',
    });

    expect(response.status).toBe('delivered');
    expect(response.mode).toBe('test_email');
    expect(receivedBodies).toEqual([
      {
        host: 'smtp.draft.example.com',
        port: 587,
        tls_mode: 'starttls',
        from_address: 'alerts@unbak.example.com',
        username: 'alerts-relay',
        secret_id: null,
        test_recipient: 'ops@example.com',
      },
    ]);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('useTestNotificationChannelDraft posts draft channel payload without invalidating notification caches', async () => {
    const receivedBodies: unknown[] = [];
    server.use(
      http.post(`${API_BASE}/notifications/channels/test`, async ({ request }) => {
        receivedBodies.push(await request.json());
        return HttpResponse.json({
          channel_kind: 'generic_webhook',
          event_kind: 'run_failed',
          status: 'delivered',
          http_status: 200,
          latency_ms: 35,
          error_detail: null,
          request_payload_preview: null,
          response_body_snippet: 'ok',
          tested_at: '2026-12-25T00:00:00Z',
        });
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    queryClient.setQueryData(['notifications', 'channels'], []);
    queryClient.setQueryData(['notifications', 'deliveries'], []);
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => useTestNotificationChannelDraft(), { wrapper });
    const response = await result.current.mutateAsync({
      channel_id: '00000000-0000-4000-8020-000000000001',
      name: 'Draft SIEM Hook',
      kind: 'generic_webhook',
      url: 'https://siem.example.com/hook',
      recipients: [],
      events: ['run_failed'],
      secret_id: null,
    });

    expect(response.status).toBe('delivered');
    expect(response.http_status).toBe(200);
    expect(receivedBodies).toEqual([
      {
        channel_id: '00000000-0000-4000-8020-000000000001',
        name: 'Draft SIEM Hook',
        kind: 'generic_webhook',
        url: 'https://siem.example.com/hook',
        recipients: [],
        events: ['run_failed'],
        secret_id: null,
      },
    ]);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });
});

describe('useClearPipeline', () => {
  afterEach(() => {
    setBearerToken(null);
  });

  it('posts to /pipelines/{id}/clear for all tables or selected tables, rejects unknown tables, and invalidates run/audit/sync-summary caches', async () => {
    setBearerToken(issueMockSession('riley.operator').accessToken);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => useClearPipeline(), { wrapper });

    const fullClearRun = await result.current.mutateAsync({
      pipelineId: PIPELINE_CLINICAL,
      body: {},
    });
    expect(fullClearRun.clear_only).toBe(true);
    expect(fullClearRun.snapshot_id).toBeNull();
    expect(fullClearRun.partitions.length).toBeGreaterThanOrEqual(2);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['runs', 'list'] });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['pipeline-sync-summary', PIPELINE_CLINICAL],
    });

    const scopedRun = await result.current.mutateAsync({
      pipelineId: PIPELINE_CLINICAL,
      body: { selected_tables: ['dbo.Patients'] },
    });
    expect(scopedRun.clear_only).toBe(true);
    expect(scopedRun.selected_tables).toEqual(['dbo.Patients']);
    expect(scopedRun.partitions).toHaveLength(1);
    expect(scopedRun.partitions[0]?.table_name).toBe('Patients');

    await expect(
      result.current.mutateAsync({
        pipelineId: PIPELINE_CLINICAL,
        body: { selected_tables: ['dbo.DoesNotExist'] },
      }),
    ).rejects.toThrow(/unknown table in selected_tables/i);
  });
});

describe('useSiblingPolicyTables', () => {
  function makePipe(
    overrides: Partial<Pipeline> &
      Pick<Pipeline, 'id' | 'sink_id' | 'policy_id' | 'policy_version'>,
  ): Pipeline {
    return {
      name: `pipe-${overrides.id}`,
      connection_id: '00000000-0000-4000-8002-000000000001',
      target_mode: 'raw',
      drift_policy: 'warn',
      destination_namespace_mode: 'destination_defined',
      destination_namespace_format: null,
      destination_table_prefix: null,
      pre_run_freshness_check_enabled: true,
      pre_run_freshness_limit_secs: 900,
      pending_freshness_discovery_job_id: null,
      pending_freshness_scheduled_for: null,
      pending_freshness_snapshot_at: null,
      schedule_cron: null,
      schedule_timezone: null,
      schedule_enabled: false,
      next_run_at: null,
      last_scheduled_at: null,
      consecutive_failures: 0,
      first_failure_at: null,
      failure_warning_sent_at: null,
      auto_disabled_at: null,
      auto_disable_reason: null,
      failure_warning_count: 20,
      failure_warning_window_hours: 96,
      failure_auto_disable_count: 30,
      failure_auto_disable_window_hours: 168,
      post_job_scripts: [],
      retry_max_attempts: 5,
      retry_initial_delay_secs: 10,
      retry_max_delay_secs: 300,
      retry_backoff_multiplier: 2,
      created_by: '00000000-0000-4000-8001-000000000002',
      created_at: '2026-12-01T00:00:00Z',
      tags: [],
      ...overrides,
    };
  }

  it('issues one sink projection request, filters excludePipelineId in memory on shared cache, and keeps policyTablesByKey and refetchFailed stable across re-renders', async () => {
    const sinkId = '00000000-0000-4000-8003-000000000777';
    const pol1 = '00000000-0000-4000-8007-000000000101';
    const pol2 = '00000000-0000-4000-8007-000000000102';
    const pipe1 = makePipe({ id: 'pipe-1', sink_id: sinkId, policy_id: pol1, policy_version: 1 });
    const pipe2 = makePipe({ id: 'pipe-2', sink_id: sinkId, policy_id: pol2, policy_version: 2 });
    const pipe3 = makePipe({ id: 'pipe-3', sink_id: sinkId, policy_id: pol1, policy_version: 1 });

    let sinkProjectionCalls = 0;
    let exportCalls = 0;

    server.use(
      http.get(`${API_BASE}/sinks/${sinkId}/policy-tables`, () => {
        sinkProjectionCalls += 1;
        return HttpResponse.json([
          {
            policy_id: pol1,
            policy_version: 1,
            state: 'approved',
            tables: [{ schema_name: 'dbo', table_name: 'Patients' }],
          },
          {
            policy_id: pol2,
            policy_version: 2,
            state: 'approved',
            tables: [{ schema_name: 'billing', table_name: 'Claims' }],
          },
        ]);
      }),
      http.get(`${API_BASE}/policies/:id/export`, () => {
        exportCalls += 1;
        return HttpResponse.json({ error: 'should not be called' }, { status: 500 });
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result, rerender } = renderHook(
      ({
        pipelines,
        excludePipelineId,
      }: {
        pipelines: readonly Pipeline[];
        excludePipelineId?: string;
      }) =>
        useSiblingPolicyTables(
          sinkId,
          pipelines,
          excludePipelineId ? { excludePipelineId } : undefined,
        ),
      {
        wrapper,
        initialProps: {
          pipelines: [pipe1, pipe2, pipe3] as readonly Pipeline[],
          excludePipelineId: undefined as string | undefined,
        },
      },
    );

    await waitFor(() => {
      expect(result.current.policyTablesByKey.size).toBe(2);
    });
    expect(sinkProjectionCalls).toBe(1);
    expect(exportCalls).toBe(0);
    expect(result.current.policyTablesByKey.get(`${pol1}:1`)).toEqual([
      { schema_name: 'dbo', table_name: 'Patients' },
    ]);
    expect(result.current.policyTablesByKey.get(`${pol2}:2`)).toEqual([
      { schema_name: 'billing', table_name: 'Claims' },
    ]);

    const firstMap = result.current.policyTablesByKey;
    const firstRefetch = result.current.refetchFailed;

    // Re-render with a fresh array instance containing the same sibling policy keys -> zero new allocations.
    rerender({ pipelines: [pipe1, pipe2, pipe3], excludePipelineId: undefined });
    expect(result.current.policyTablesByKey).toBe(firstMap);
    expect(result.current.refetchFailed).toBe(firstRefetch);
    expect(sinkProjectionCalls).toBe(1);

    // Exclude pipe2 (the only pipeline on pol2:2) -> filtered in memory using the SAME cached sink query.
    rerender({ pipelines: [pipe1, pipe2, pipe3], excludePipelineId: 'pipe-2' });
    expect(result.current.policyTablesByKey.size).toBe(1);
    expect(result.current.policyTablesByKey.has(`${pol1}:1`)).toBe(true);
    expect(result.current.policyTablesByKey.has(`${pol2}:2`)).toBe(false);
    expect(sinkProjectionCalls).toBe(1);
  });

  it('retries the single sink projection query via refetchFailed after a transient error', async () => {
    const sinkId = '00000000-0000-4000-8003-000000000778';
    const pol1 = '00000000-0000-4000-8007-000000000201';
    const pipe1 = makePipe({
      id: 'pipe-err-1',
      sink_id: sinkId,
      policy_id: pol1,
      policy_version: 1,
    });
    let shouldFail = true;
    let calls = 0;

    server.use(
      http.get(`${API_BASE}/sinks/${sinkId}/policy-tables`, () => {
        calls += 1;
        if (shouldFail) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'transient error' } },
            { status: 500 },
          );
        }
        return HttpResponse.json([
          {
            policy_id: pol1,
            policy_version: 1,
            state: 'approved',
            tables: [{ schema_name: 'dbo', table_name: 'Orders' }],
          },
        ]);
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => useSiblingPolicyTables(sinkId, [pipe1]), { wrapper });

    await waitFor(() => {
      expect(result.current.hasError).toBe(true);
    });
    expect(calls).toBe(1);
    expect(result.current.policyTablesByKey.size).toBe(0);

    shouldFail = false;
    await act(async () => {
      await result.current.refetchFailed();
    });

    await waitFor(() => {
      expect(result.current.hasError).toBe(false);
      expect(result.current.policyTablesByKey.get(`${pol1}:1`)).toEqual([
        { schema_name: 'dbo', table_name: 'Orders' },
      ]);
    });
    expect(calls).toBe(2);
  });

  it('invalidates [sinks, sinkId, policy-tables] on pipeline create, clone, update, and delete mutations', async () => {
    const sinkId = '00000000-0000-4000-8003-000000000779';
    const pol1 = '00000000-0000-4000-8007-000000000301';
    const createdPipe = makePipe({
      id: 'pipe-created',
      sink_id: sinkId,
      policy_id: pol1,
      policy_version: 1,
    });
    const clonedPipe = makePipe({
      id: 'pipe-cloned',
      sink_id: sinkId,
      policy_id: pol1,
      policy_version: 1,
    });

    server.use(
      http.post(`${API_BASE}/pipelines`, () => HttpResponse.json(createdPipe, { status: 201 })),
      http.post(`${API_BASE}/pipelines/pipe-created/clone`, () =>
        HttpResponse.json(clonedPipe, { status: 201 }),
      ),
      http.patch(`${API_BASE}/pipelines/pipe-created`, () => HttpResponse.json(createdPipe)),
      http.delete(`${API_BASE}/pipelines/pipe-created`, () =>
        HttpResponse.json({ pipeline_id: 'pipe-created', deleted: true }),
      ),
    );

    const makeSeeded = () => {
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      qc.setQueryData(['sinks', sinkId, 'policy-tables'], []);
      return qc;
    };

    // Create
    {
      const qc = makeSeeded();
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => useCreatePipeline(), { wrapper });
      await result.current.mutateAsync({
        name: 'pipe-created',
        connection_id: '00000000-0000-4000-8002-000000000001',
        sink_id: sinkId,
        policy_id: pol1,
        policy_version: 1,
        target_mode: 'raw',
      });
      expect(qc.getQueryState(['sinks', sinkId, 'policy-tables'])?.isInvalidated).toBe(true);
    }

    // Clone
    {
      const qc = makeSeeded();
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => useClonePipeline(), { wrapper });
      await result.current.mutateAsync({
        sourcePipelineId: 'pipe-created',
        body: { name: 'pipe-cloned' },
      });
      expect(qc.getQueryState(['sinks', sinkId, 'policy-tables'])?.isInvalidated).toBe(true);
    }

    // Update
    {
      const qc = makeSeeded();
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => useUpdatePipeline(), { wrapper });
      await result.current.mutateAsync({
        pipelineId: 'pipe-created',
        body: { policy_version: 2 },
      });
      expect(qc.getQueryState(['sinks', sinkId, 'policy-tables'])?.isInvalidated).toBe(true);
    }

    // Delete
    {
      const qc = makeSeeded();
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => useDeletePipeline(), { wrapper });
      await result.current.mutateAsync('pipe-created');
      expect(qc.getQueryState(['sinks', sinkId, 'policy-tables'])?.isInvalidated).toBe(true);
    }
  });
});

function makePolicyExportFixture(
  policyId: string,
  version: number,
  state: PolicyVersionState,
  versionId = `00000000-0000-4000-8009-${String(version).padStart(12, '0')}`,
): PolicyExport {
  return {
    export_version: '1',
    policy: {
      id: policyId,
      name: 'clinical-policy',
      description: 'Clinical de-id policy',
      environment: 'lower-env',
      target_mode: 'lake',
      connection_id: '00000000-0000-4000-8002-000000000001',
      sink_id: '00000000-0000-4000-8003-000000000001',
      latest_version: version,
      latest_version_state: state,
      created_by: '00000000-0000-4000-8001-000000000002',
      created_at: '2026-12-14T00:00:00Z',
    },
    version: {
      id: versionId,
      policy_id: policyId,
      version,
      state,
      author_id: '00000000-0000-4000-8001-000000000002',
      definition: { tables: [] },
      definition_hash: `hash-v${version}`,
      created_at: '2026-12-14T00:00:00Z',
      submitted_at: state === 'draft' ? null : '2026-12-14T00:01:00Z',
      finalized_at:
        state === 'approved' || state === 'rejected' || state === 'retired'
          ? '2026-12-14T00:02:00Z'
          : null,
    },
    approvals: [],
  };
}

describe('usePolicyVersion staleTime and usePolicyDecision approval retirement invalidation', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('expires approved, draft, and in_review exports after CONNECTIONS_HYDRATION_STALE_TIME_MS while keeping rejected and retired exports immutable', async () => {
    vi.useFakeTimers();
    const policyId = '00000000-0000-4000-8008-000000000951';
    const statesByVersion: Record<number, PolicyVersionState> = {
      1: 'approved',
      2: 'draft',
      3: 'in_review',
      4: 'rejected',
      5: 'retired',
    };
    const fetchCounts: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };

    server.use(
      http.get(`${API_BASE}/policies/${policyId}/export`, ({ request }) => {
        const version = Number(new URL(request.url).searchParams.get('version'));
        fetchCounts[version] = (fetchCounts[version] ?? 0) + 1;
        const state = statesByVersion[version] ?? 'draft';
        return HttpResponse.json(makePolicyExportFixture(policyId, version, state));
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const initialHooks = [1, 2, 3, 4, 5].map((version) =>
      renderHook(() => usePolicyVersion(policyId, version), { wrapper }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(fetchCounts).toEqual({ 1: 1, 2: 1, 3: 1, 4: 1, 5: 1 });
    expect(initialHooks[0]!.result.current.data?.version.state).toBe('approved');
    for (const hook of initialHooks) {
      hook.unmount();
    }

    // Simulate a server-side retirement missed while the tab was backgrounded.
    statesByVersion[1] = 'retired';

    // Advance past CONNECTIONS_HYDRATION_STALE_TIME_MS and remount each version query.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONNECTIONS_HYDRATION_STALE_TIME_MS + 1_000);
    });

    const remountedHooks = [1, 2, 3, 4, 5].map((version) =>
      renderHook(() => usePolicyVersion(policyId, version), { wrapper }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });

    // Non-terminal states ('approved', 'draft', 'in_review') refetched; terminal states did not.
    expect(fetchCounts).toEqual({ 1: 2, 2: 2, 3: 2, 4: 1, 5: 1 });
    expect(remountedHooks[0]!.result.current.data?.version.state).toBe('retired');
    for (const hook of remountedHooks) {
      hook.unmount();
    }
  });

  it('usePolicyDecision approval invalidates the decided version and cached approved predecessors while leaving rejected, retired, and other policies untouched', async () => {
    const targetPolicyId = '00000000-0000-4000-8008-000000000952';
    const otherPolicyId = '00000000-0000-4000-8008-000000000953';
    let v3State: PolicyVersionState = 'approved';

    server.use(
      http.get(`${API_BASE}/policies/${targetPolicyId}/export`, ({ request }) => {
        const version = Number(new URL(request.url).searchParams.get('version'));
        if (version === 3) {
          return HttpResponse.json(makePolicyExportFixture(targetPolicyId, 3, v3State));
        }
        return HttpResponse.json(makePolicyExportFixture(targetPolicyId, version, 'approved'));
      }),
      http.post(`${API_BASE}/policies/${targetPolicyId}/versions/4/approve`, () => {
        v3State = 'retired';
        return HttpResponse.json(makePolicyExportFixture(targetPolicyId, 4, 'approved').version);
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    qc.setQueryData(
      ['policies', targetPolicyId, 'versions', 1],
      makePolicyExportFixture(targetPolicyId, 1, 'retired'),
    );
    qc.setQueryData(
      ['policies', targetPolicyId, 'versions', 2],
      makePolicyExportFixture(targetPolicyId, 2, 'rejected'),
    );
    qc.setQueryData(
      ['policies', targetPolicyId, 'versions', 4],
      makePolicyExportFixture(targetPolicyId, 4, 'in_review'),
    );
    qc.setQueryData(
      ['policies', otherPolicyId, 'versions', 1],
      makePolicyExportFixture(otherPolicyId, 1, 'approved'),
    );

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const { result: v3Hook } = renderHook(() => usePolicyVersion(targetPolicyId, 3), { wrapper });
    await waitFor(() => {
      expect(v3Hook.current.data?.version.state).toBe('approved');
    });

    const { result: decisionHook } = renderHook(() => usePolicyDecision(), { wrapper });
    await decisionHook.current.mutateAsync({
      policyId: targetPolicyId,
      version: 4,
      decision: 'approve',
      body: { comment: 'Approved v4' },
    });

    await waitFor(() => {
      expect(v3Hook.current.data?.version.state).toBe('retired');
    });
    expect(qc.getQueryState(['policies', targetPolicyId, 'versions', 4])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['policies', targetPolicyId, 'versions', 1])?.isInvalidated).toBe(
      false,
    );
    expect(qc.getQueryState(['policies', targetPolicyId, 'versions', 2])?.isInvalidated).toBe(
      false,
    );
    expect(qc.getQueryState(['policies', otherPolicyId, 'versions', 1])?.isInvalidated).toBe(false);
  });

  it('usePolicyDecision rejection invalidates only the rejected version and preserves cached approved versions', async () => {
    const targetPolicyId = '00000000-0000-4000-8008-000000000954';

    server.use(
      http.post(`${API_BASE}/policies/${targetPolicyId}/versions/4/reject`, () =>
        HttpResponse.json(makePolicyExportFixture(targetPolicyId, 4, 'rejected').version),
      ),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    qc.setQueryData(
      ['policies', targetPolicyId, 'versions', 3],
      makePolicyExportFixture(targetPolicyId, 3, 'approved'),
    );
    qc.setQueryData(
      ['policies', targetPolicyId, 'versions', 4],
      makePolicyExportFixture(targetPolicyId, 4, 'in_review'),
    );

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => usePolicyDecision(), { wrapper });
    await result.current.mutateAsync({
      policyId: targetPolicyId,
      version: 4,
      decision: 'reject',
      body: { comment: 'Needs revisions' },
    });

    expect(qc.getQueryState(['policies', targetPolicyId, 'versions', 4])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['policies', targetPolicyId, 'versions', 3])?.isInvalidated).toBe(
      false,
    );
  });
});

describe('centralized resource mutation invalidation registry', () => {
  function createTrackedClient() {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const removeSpy = vi.spyOn(queryClient, 'removeQueries');
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    return { queryClient, invalidateSpy, removeSpy, wrapper };
  }

  function expectRegistryInvalidations(
    invalidateSpy: ReturnType<typeof vi.spyOn>,
    key: ResourceInvalidationKey,
    extraFilters: readonly Record<string, unknown>[] = [],
  ) {
    const expectedFilters = [
      ...RESOURCE_INVALIDATION_REGISTRY[key].map(toInvalidateQueryFilter),
      ...extraFilters,
    ];
    expect(invalidateSpy).toHaveBeenCalledTimes(expectedFilters.length);
    for (const filter of expectedFilters) {
      expect(invalidateSpy).toHaveBeenCalledWith(filter);
    }
  }

  it('invalidates coupled keys for connection create, update, and delete mutations', async () => {
    const connId = '00000000-0000-4000-8002-000000000951';
    const connPayload = {
      id: connId,
      name: 'conn-registry',
      kind: 'postgres',
      config: { host: 'db.example.com', port: 5432, database: 'claims' },
      secret_id: null,
      created_by: null,
      created_at: '2026-12-26T00:00:00Z',
    };

    server.use(
      http.post(`${API_BASE}/connections`, () => HttpResponse.json(connPayload, { status: 201 })),
      http.patch(`${API_BASE}/connections/${connId}`, () => HttpResponse.json(connPayload)),
      http.delete(`${API_BASE}/connections/${connId}`, () => HttpResponse.json({ deleted: true })),
    );

    const { invalidateSpy, removeSpy, wrapper } = createTrackedClient();

    const createHook = renderHook(() => useCreateConnection(), { wrapper });
    await createHook.result.current.mutateAsync({
      name: 'conn-registry',
      kind: 'postgres',
      config: { host: 'db.example.com', port: 5432, database: 'claims' },
      secret_id: null,
    });
    expectRegistryInvalidations(invalidateSpy, 'connection_created');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['keys'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['audit'] });

    invalidateSpy.mockClear();
    const updateHook = renderHook(() => useUpdateConnection(), { wrapper });
    await updateHook.result.current.mutateAsync({ id: connId, body: { name: 'conn-renamed' } });
    expectRegistryInvalidations(invalidateSpy, 'connection_updated');
    expect(invalidateSpy).not.toHaveBeenCalledWith({
      queryKey: ['governance', 'readiness'],
      exact: true,
    });

    invalidateSpy.mockClear();
    const deleteHook = renderHook(() => useDeleteConnection(), { wrapper });
    await deleteHook.result.current.mutateAsync(connId);
    expectRegistryInvalidations(invalidateSpy, 'connection_deleted');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['snapshots'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['policies'], exact: true });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['policies', 'include-archived'],
      exact: true,
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['approvals', 'queue'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['pipelines'] });
    expect(removeSpy).toHaveBeenCalledWith({ queryKey: ['connections', connId] });
  });

  it('invalidates sinks, keys, governance readiness, and audit for sink create, update, and delete mutations', async () => {
    const sinkId = '00000000-0000-4000-8003-000000000951';
    const sinkPayload = {
      id: sinkId,
      name: 'sink-registry',
      kind: 'clickhouse',
      object_store_url: null,
      config: { endpoint: 'http://clickhouse.example:8123', database: 'analytics' },
      secret_id: null,
      created_at: '2026-12-26T00:00:00Z',
    };

    server.use(
      http.post(`${API_BASE}/sinks`, () => HttpResponse.json(sinkPayload, { status: 201 })),
      http.patch(`${API_BASE}/sinks/${sinkId}`, () => HttpResponse.json(sinkPayload)),
      http.delete(`${API_BASE}/sinks/${sinkId}`, () => HttpResponse.json({ deleted: true })),
    );

    const { invalidateSpy, wrapper } = createTrackedClient();

    const createHook = renderHook(() => useCreateSink(), { wrapper });
    await createHook.result.current.mutateAsync({
      name: 'sink-registry',
      kind: 'clickhouse',
      config: { endpoint: 'http://clickhouse.example:8123', database: 'analytics' },
      secret_id: null,
    });
    expectRegistryInvalidations(invalidateSpy, 'sink_mutated');

    invalidateSpy.mockClear();
    const updateHook = renderHook(() => useUpdateSink(), { wrapper });
    await updateHook.result.current.mutateAsync({ id: sinkId, body: { name: 'sink-renamed' } });
    expectRegistryInvalidations(invalidateSpy, 'sink_mutated');

    invalidateSpy.mockClear();
    const deleteHook = renderHook(() => useDeleteSink(), { wrapper });
    await deleteHook.result.current.mutateAsync(sinkId);
    expectRegistryInvalidations(invalidateSpy, 'sink_mutated');
  });

  it('invalidates notification channels, deliveries, keys, and audit for notification channel mutations', async () => {
    const channelId = '00000000-0000-4000-8015-000000000951';
    const channelPayload = {
      id: channelId,
      name: 'ops-webhook',
      kind: 'webhook',
      enabled: true,
      events: ['run_failed'],
      pipeline_ids: [],
      url: 'https://hooks.example.test/unbak',
      signing_secret_id: null,
      headers: [],
      created_at: '2026-12-26T00:00:00Z',
      updated_at: '2026-12-26T00:00:00Z',
    };

    server.use(
      http.post(`${API_BASE}/notifications/channels`, () =>
        HttpResponse.json(channelPayload, { status: 201 }),
      ),
      http.patch(`${API_BASE}/notifications/channels/${channelId}`, () =>
        HttpResponse.json(channelPayload),
      ),
      http.delete(`${API_BASE}/notifications/channels/${channelId}`, () =>
        HttpResponse.json({ deleted: true }),
      ),
    );

    const { invalidateSpy, wrapper } = createTrackedClient();

    const createHook = renderHook(() => useCreateNotificationChannel(), { wrapper });
    await createHook.result.current.mutateAsync({
      name: 'ops-webhook',
      kind: 'generic_webhook',
      enabled: true,
      events: ['run_failed'],
      environments: ['lower-env'],
      pipeline_ids: [],
      recipients: [],
      url: 'https://hooks.example.test/unbak',
    });
    expectRegistryInvalidations(invalidateSpy, 'notification_channel_mutated');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['keys'] });

    invalidateSpy.mockClear();
    const updateHook = renderHook(() => useUpdateNotificationChannel(), { wrapper });
    await updateHook.result.current.mutateAsync({
      id: channelId,
      body: { name: 'ops-webhook-v2' },
    });
    expectRegistryInvalidations(invalidateSpy, 'notification_channel_mutated');

    invalidateSpy.mockClear();
    const deleteHook = renderHook(() => useDeleteNotificationChannel(), { wrapper });
    await deleteHook.result.current.mutateAsync(channelId);
    expectRegistryInvalidations(invalidateSpy, 'notification_channel_mutated');
  });

  it('invalidates policy lists, approval queue, pipelines, readiness, transform preset usage, and audit for all policy mutations', async () => {
    const policyId = '00000000-0000-4000-8008-000000000961';
    const policyPayload = {
      id: policyId,
      name: 'policy-registry',
      description: '',
      environment: 'lower-env',
      target_mode: 'lake',
      connection_id: '00000000-0000-4000-8002-000000000001',
      sink_id: '00000000-0000-4000-8003-000000000001',
      latest_version: 1,
      latest_version_state: 'draft',
      created_by: null,
      created_at: '2026-12-26T00:00:00Z',
    };

    server.use(
      http.post(`${API_BASE}/policies`, () => HttpResponse.json(policyPayload, { status: 201 })),
      http.patch(`${API_BASE}/policies/${policyId}`, () => HttpResponse.json(policyPayload)),
      http.post(`${API_BASE}/policies/${policyId}/clone`, () =>
        HttpResponse.json(
          { ...policyPayload, id: '00000000-0000-4000-8008-000000000962' },
          { status: 201 },
        ),
      ),
      http.post(`${API_BASE}/policies/${policyId}/archive`, () => HttpResponse.json(policyPayload)),
      http.post(`${API_BASE}/policies/${policyId}/restore`, () => HttpResponse.json(policyPayload)),
    );

    const { invalidateSpy, wrapper } = createTrackedClient();

    const createHook = renderHook(() => useCreatePolicy(), { wrapper });
    await createHook.result.current.mutateAsync({
      name: 'policy-registry',
      description: '',
      environment: 'lower-env',
      target_mode: 'lake',
      connection_id: '00000000-0000-4000-8002-000000000001',
      sink_id: '00000000-0000-4000-8003-000000000001',
    });
    expectRegistryInvalidations(invalidateSpy, 'policy_mutated');

    invalidateSpy.mockClear();
    const updateHook = renderHook(() => useUpdatePolicy(policyId), { wrapper });
    await updateHook.result.current.mutateAsync({ description: 'Updated' });
    expectRegistryInvalidations(invalidateSpy, 'policy_mutated');

    invalidateSpy.mockClear();
    const cloneHook = renderHook(() => useClonePolicy(), { wrapper });
    await cloneHook.result.current.mutateAsync({
      sourcePolicyId: policyId,
      body: { name: 'policy-registry-clone' },
    });
    expectRegistryInvalidations(invalidateSpy, 'policy_mutated');

    invalidateSpy.mockClear();
    const archiveHook = renderHook(() => useArchivePolicy(), { wrapper });
    await archiveHook.result.current.mutateAsync(policyId);
    expectRegistryInvalidations(invalidateSpy, 'policy_mutated');

    invalidateSpy.mockClear();
    const restoreHook = renderHook(() => useRestorePolicy(), { wrapper });
    await restoreHook.result.current.mutateAsync(policyId);
    expectRegistryInvalidations(invalidateSpy, 'policy_mutated');
  });

  it('invalidates audit, governance readiness, and notification channels (on delete) across all pipeline mutations', async () => {
    const pipelineId = '00000000-0000-4000-800a-000000000961';
    const clonedPipelineId = '00000000-0000-4000-800a-000000000962';
    const importedPipelineId = '00000000-0000-4000-800a-000000000963';
    const sinkId = '00000000-0000-4000-8003-000000000001';
    const connId = '00000000-0000-4000-8002-000000000001';
    const policyId = '00000000-0000-4000-8008-000000000001';

    const makePipelineResponse = (id: string) => ({
      id,
      name: `pipe-${id}`,
      connection_id: connId,
      sink_id: sinkId,
      policy_id: policyId,
      policy_version: 1,
      target_mode: 'lake',
      drift_policy: 'warn',
      created_by: null,
      created_at: '2026-12-26T00:00:00Z',
    });

    server.use(
      http.post(`${API_BASE}/pipelines`, () =>
        HttpResponse.json(makePipelineResponse(pipelineId), { status: 201 }),
      ),
      http.post(`${API_BASE}/pipelines/${pipelineId}/clone`, () =>
        HttpResponse.json(makePipelineResponse(clonedPipelineId), { status: 201 }),
      ),
      http.post(`${API_BASE}/pipelines/import`, () =>
        HttpResponse.json(makePipelineResponse(importedPipelineId), { status: 201 }),
      ),
      http.patch(`${API_BASE}/pipelines/${pipelineId}`, () =>
        HttpResponse.json(makePipelineResponse(pipelineId)),
      ),
      http.patch(`${API_BASE}/pipelines/${pipelineId}/schedule`, () =>
        HttpResponse.json(makePipelineResponse(pipelineId)),
      ),
      http.post(`${API_BASE}/pipelines/bulk-schedule`, () =>
        HttpResponse.json({ updated: 1, skipped: 0, failures: [] }),
      ),
      http.delete(`${API_BASE}/pipelines/${pipelineId}`, () =>
        HttpResponse.json({ pipeline_id: pipelineId, deleted: true }),
      ),
    );

    const { invalidateSpy, wrapper } = createTrackedClient();

    const createHook = renderHook(() => useCreatePipeline(), { wrapper });
    await createHook.result.current.mutateAsync({
      name: 'pipe-create',
      connection_id: connId,
      sink_id: sinkId,
      policy_id: policyId,
      policy_version: 1,
      target_mode: 'lake',
    });
    expectRegistryInvalidations(invalidateSpy, 'pipeline_created', [
      { queryKey: ['pipeline-timeline', pipelineId] },
    ]);

    invalidateSpy.mockClear();
    const cloneHook = renderHook(() => useClonePipeline(), { wrapper });
    await cloneHook.result.current.mutateAsync({
      sourcePipelineId: pipelineId,
      body: { name: 'pipe-clone' },
    });
    expectRegistryInvalidations(invalidateSpy, 'pipeline_created', [
      { queryKey: ['pipeline-timeline', clonedPipelineId] },
    ]);

    invalidateSpy.mockClear();
    const importHook = renderHook(() => useImportPipeline(), { wrapper });
    await importHook.result.current.mutateAsync({
      export: {
        export_version: '1',
        pipeline: {
          name: 'pipe-import',
          connection_id: connId,
          sink_id: sinkId,
          policy_id: policyId,
          policy_version: 1,
          target_mode: 'lake',
          drift_policy: 'warn',
        },
      },
    });
    expectRegistryInvalidations(invalidateSpy, 'pipeline_created', [
      { queryKey: ['pipeline-timeline', importedPipelineId] },
    ]);

    invalidateSpy.mockClear();
    const updateHook = renderHook(() => useUpdatePipeline(), { wrapper });
    await updateHook.result.current.mutateAsync({
      pipelineId,
      body: { name: 'pipe-updated' },
    });
    expectRegistryInvalidations(invalidateSpy, 'pipeline_updated', [
      { queryKey: ['pipeline-timeline', pipelineId] },
    ]);

    invalidateSpy.mockClear();
    const scheduleHook = renderHook(() => useUpdatePipelineSchedule(), { wrapper });
    await scheduleHook.result.current.mutateAsync({
      pipelineId,
      body: { schedule_cron: '0 * * * *', schedule_enabled: true },
    });
    expectRegistryInvalidations(invalidateSpy, 'pipeline_schedule_updated', [
      { queryKey: ['pipeline-timeline', pipelineId] },
    ]);

    invalidateSpy.mockClear();
    const bulkScheduleHook = renderHook(() => useBulkUpdatePipelineSchedule(), { wrapper });
    await bulkScheduleHook.result.current.mutateAsync({
      pipeline_ids: [pipelineId],
      schedule_enabled: false,
    });
    expectRegistryInvalidations(invalidateSpy, 'pipeline_schedule_updated', [
      { queryKey: ['pipeline-timeline'] },
    ]);

    invalidateSpy.mockClear();
    const deleteHook = renderHook(() => useDeletePipeline(), { wrapper });
    await deleteHook.result.current.mutateAsync(pipelineId);
    expectRegistryInvalidations(invalidateSpy, 'pipeline_deleted');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['notifications', 'channels'] });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['governance', 'readiness'],
      exact: true,
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['audit'] });
  });

  it('invalidates policy lists, approval queue, and pipelines on useSeedSampleDataset to match useDeleteSampleDataset', async () => {
    server.use(
      http.post(`${API_BASE}/onboarding/sample-dataset`, () =>
        HttpResponse.json({ created: true }),
      ),
      http.delete(`${API_BASE}/onboarding/sample-dataset`, () =>
        HttpResponse.json({ deleted: true }),
      ),
    );

    const { queryClient, invalidateSpy, removeSpy, wrapper } = createTrackedClient();
    queryClient.setQueryData(['workspaces', { includeArchived: false }], []);
    queryClient.setQueryData(['workspaces', { includeArchived: true }], []);

    const seedHook = renderHook(() => useSeedSampleDataset(), { wrapper });
    await seedHook.result.current.mutateAsync();
    expectRegistryInvalidations(invalidateSpy, 'sample_dataset');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['workspaces'] });
    expect(
      queryClient.getQueryState(['workspaces', { includeArchived: false }])?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(['workspaces', { includeArchived: true }])?.isInvalidated,
    ).toBe(true);

    invalidateSpy.mockClear();
    queryClient.setQueryData(['workspaces', { includeArchived: false }], []);
    queryClient.setQueryData(['workspaces', { includeArchived: true }], []);
    const deleteHook = renderHook(() => useDeleteSampleDataset(), { wrapper });
    await deleteHook.result.current.mutateAsync({ cascade: true });
    expectRegistryInvalidations(invalidateSpy, 'sample_dataset');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['workspaces'] });
    expect(
      queryClient.getQueryState(['workspaces', { includeArchived: false }])?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(['workspaces', { includeArchived: true }])?.isInvalidated,
    ).toBe(true);
    expect(removeSpy).toHaveBeenCalledWith({ queryKey: ['snapshots'] });
  });
});
