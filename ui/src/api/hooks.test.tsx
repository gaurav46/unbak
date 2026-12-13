import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { server } from '../mocks/server';
import { API_BASE } from './client';
import { REVIEW_CONCURRENCY_LIMIT, useReviewClassifications } from './hooks';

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
