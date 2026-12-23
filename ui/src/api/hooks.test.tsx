import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RealtimeConnectionContext } from '../context/RealtimeContext';
import { PIPELINE_CLINICAL, POLICY_CLINICAL } from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { API_BASE, apiCall, setBearerToken } from './client';
import {
  PRIVACY_SUMMARY_GC_TIME_MS,
  REVIEW_CONCURRENCY_LIMIT,
  setRunPollIntervalMs,
  useCreateConnection,
  useCreatePolicy,
  useCreatePolicyVersion,
  useDeleteConnection,
  useDeletePipeline,
  useDiscoveryJobs,
  usePolicyDecision,
  usePolicyPrivacySummary,
  usePolicyVersions,
  usePolicyVersionSummaries,
  useReviewClassifications,
  useRun,
  useSubmitPolicyVersion,
  useUpdateConnection,
  useUpdatePipeline,
} from './hooks';
import * as privacySummaryLib from '../lib/privacySummary';
import type { PolicyPrivacySummaryRequest, PolicyPrivacySummaryResponse } from './types';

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
        <RealtimeConnectionContext.Provider
          value={{ connectionState: 'connected', transportKind: 'direct-ws' }}
        >
          <ActiveRunProbe runId={runId} />
        </RealtimeConnectionContext.Provider>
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
        <RealtimeConnectionContext.Provider
          value={{ connectionState: 'reconnecting', transportKind: 'direct-ws' }}
        >
          <ActiveRunProbe runId={runId} />
        </RealtimeConnectionContext.Provider>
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
        <RealtimeConnectionContext.Provider
          value={{ connectionState: 'disconnected', transportKind: 'direct-ws' }}
        >
          <ActiveRunProbe runId={runId} />
        </RealtimeConnectionContext.Provider>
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
        <RealtimeConnectionContext.Provider
          value={{ connectionState: 'connected', transportKind: 'direct-ws' }}
        >
          <ActiveRunProbe runId={runId} />
        </RealtimeConnectionContext.Provider>
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(getRunCount).toBe(countAtReconnect);

    unmount();
  });
});

describe('useReviewClassifications', () => {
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
        <RealtimeConnectionContext.Provider
          value={{ connectionState: 'connected', transportKind: 'direct-ws' }}
        >
          <ActiveDiscoveryJobsProbe connectionId={connectionId} />
        </RealtimeConnectionContext.Provider>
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
        <RealtimeConnectionContext.Provider
          value={{ connectionState: 'reconnecting', transportKind: 'direct-ws' }}
        >
          <ActiveDiscoveryJobsProbe connectionId={connectionId} />
        </RealtimeConnectionContext.Provider>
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
        <RealtimeConnectionContext.Provider
          value={{ connectionState: 'disconnected', transportKind: 'direct-ws' }}
        >
          <ActiveDiscoveryJobsProbe connectionId={connectionId} />
        </RealtimeConnectionContext.Provider>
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
        <RealtimeConnectionContext.Provider
          value={{ connectionState: 'connected', transportKind: 'direct-ws' }}
        >
          <ActiveDiscoveryJobsProbe connectionId={connectionId} />
        </RealtimeConnectionContext.Provider>
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(getJobsCount).toBe(countAtReconnect);

    unmount();
  });
});

describe('useCreateConnection scoped invalidation', () => {
  it('invalidates only ["connections"] with exact: true without refetching existing connection snapshots or discovery jobs', async () => {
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
    expect(queryClient.getQueryState(['connections'])?.isInvalidated).toBe(true);
    expect(
      queryClient.getQueryState(['connections', existingConnId, 'snapshots'])?.isInvalidated,
    ).toBe(false);
    expect(
      queryClient.getQueryState(['connections', existingConnId, 'discovery-jobs'])?.isInvalidated,
    ).toBe(false);
  });

  it('useUpdateConnection, useDeleteConnection, useUpdatePipeline, and useDeletePipeline invalidate only ["connections"] exact and clean up deleted connection child caches', async () => {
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
      for (const id of connIds) {
        qc.setQueryData(['connections', id, 'snapshots'], []);
        qc.setQueryData(['connections', id, 'discovery-jobs'], []);
      }
      qc.setQueryData(['pipelines'], []);
      qc.setQueryData(['sinks'], []);
      qc.setQueryData(['runs', 'list', {}], []);
      return qc;
    };

    const assertChildCachesUntouched = (qc: QueryClient, ids: readonly string[]) => {
      expect(qc.getQueryState(['connections', 'overview'])?.isInvalidated).toBe(false);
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
      expect(qc.getQueryState(['connections'])?.isInvalidated).toBe(true);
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
      expect(qc.getQueryState(['connections'])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(['connections', targetConnId, 'snapshots'])).toBeUndefined();
      expect(qc.getQueryState(['connections', targetConnId, 'discovery-jobs'])).toBeUndefined();
      assertChildCachesUntouched(qc, connIds.slice(1));
    }

    // 3. useUpdatePipeline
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
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['pipelines'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sinks'] });
      expect(qc.getQueryState(['connections'])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(['pipelines'])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(['sinks'])?.isInvalidated).toBe(true);
      assertChildCachesUntouched(qc, connIds);
    }

    // 4. useDeletePipeline
    {
      const qc = makeSeededClient();
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => useDeletePipeline(), { wrapper });
      await result.current.mutateAsync(targetPipelineId);

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections'], exact: true });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['pipelines'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sinks'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['runs'] });
      expect(qc.getQueryState(['connections'])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(['pipelines'])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(['sinks'])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(['runs', 'list', {}])?.isInvalidated).toBe(true);
      assertChildCachesUntouched(qc, connIds);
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
      qc.setQueryData(['policies', targetPolicyId, 'versions-list', 'all'], []);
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
        qc.getQueryState(['policies', targetPolicyId, 'versions-list', 'all'])?.isInvalidated,
      ).toBe(true);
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
        qc.getQueryState(['policies', targetPolicyId, 'versions-list', 'all'])?.isInvalidated,
      ).toBe(true);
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
        qc.getQueryState(['policies', targetPolicyId, 'versions-list', 'all'])?.isInvalidated,
      ).toBe(true);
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
      recommendation_groups: [],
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

describe('usePolicyVersionSummaries and usePolicyVersions', () => {
  afterEach(() => {
    setBearerToken(null);
  });

  it('requests include_definition=false for summaries and preserves full definitions for usePolicyVersions', async () => {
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

      const { result: fullResult } = renderHook(() => usePolicyVersions(policyId), { wrapper });
      await waitFor(() => expect(fullResult.current.isSuccess).toBe(true));
      expect(fullResult.current.data?.length).toBeGreaterThan(0);
      for (const item of fullResult.current.data ?? []) {
        expect(item.definition).toBeDefined();
      }
    } finally {
      server.events.removeListener('request:start', onRequestStart);
    }
  });
});
