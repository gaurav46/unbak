import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import type { SecretRef } from '../api/types';
import { server } from '../mocks/server';
import { useTokenizationKeyPicker } from './useTokenizationKeyPicker';

const SAMPLE_KEYS: SecretRef[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'patient-token-key',
    purpose: 'tokenization',
    kek_id: 'kek-primary-2026',
    storage_backend: 'internal_envelope',
    algorithm: 'AES-256-GCM',
    version: 1,
    created_by: '00000000-0000-4000-8000-000000000099',
    created_at: '2026-11-01T09:15:00Z',
    rotated_at: null,
    used_by: [],
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    name: 's3-clinical-backups-cred',
    purpose: 'connection_credential',
    kek_id: 'kek-primary-2026',
    storage_backend: 'internal_envelope',
    algorithm: 'AES-256-GCM',
    version: 1,
    created_by: '00000000-0000-4000-8000-000000000099',
    created_at: '2026-11-01T09:20:00Z',
    rotated_at: null,
    used_by: [],
  },
  {
    id: '00000000-0000-4000-8000-000000000003',
    name: 'member-token-key',
    purpose: 'tokenization',
    kek_id: 'kek-primary-2026',
    storage_backend: 'internal_envelope',
    algorithm: 'AES-256-GCM',
    version: 2,
    created_by: '00000000-0000-4000-8000-000000000099',
    created_at: '2026-11-01T09:25:00Z',
    rotated_at: '2026-11-28T14:00:00Z',
    used_by: [],
  },
];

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

describe('useTokenizationKeyPicker', () => {
  it('fetches keys under ["keys"], filters to purpose === "tokenization", and preserves memo stability', async () => {
    server.use(http.get(`${API_BASE}/keys`, () => HttpResponse.json(SAMPLE_KEYS)));
    const { queryClient, wrapper } = createWrapper();

    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useTokenizationKeyPicker({ enabled }),
      {
        initialProps: { enabled: true },
        wrapper,
      },
    );

    await waitFor(() => {
      expect(result.current.keysQuery.isSuccess).toBe(true);
    });

    expect(queryClient.getQueryData(['keys'])).toEqual(SAMPLE_KEYS);
    expect(result.current.tokenizationKeys.map((k) => k.name)).toEqual([
      'patient-token-key',
      'member-token-key',
    ]);
    expect(result.current.keysQueryStatus?.isLoading).toBe(false);
    expect(result.current.keysQueryStatus?.error).toBeNull();
    expect(result.current.keysQueryStatus?.isFetching).toBe(false);
    expect(typeof result.current.keysQueryStatus?.onRetry).toBe('function');

    const prevTokenizationKeys = result.current.tokenizationKeys;
    const prevStatus = result.current.keysQueryStatus;

    rerender({ enabled: true });

    expect(result.current.tokenizationKeys).toBe(prevTokenizationKeys);
    expect(result.current.keysQueryStatus).toBe(prevStatus);
  });

  it('suppresses the query and omits keysQueryStatus by default when enabled is false', () => {
    let requestCount = 0;
    server.use(
      http.get(`${API_BASE}/keys`, () => {
        requestCount += 1;
        return HttpResponse.json(SAMPLE_KEYS);
      }),
    );
    const { wrapper } = createWrapper();

    const { result } = renderHook(() => useTokenizationKeyPicker({ enabled: false }), { wrapper });

    expect(result.current.tokenizationKeys).toEqual([]);
    expect(result.current.keysQueryStatus).toBeUndefined();
    expect(result.current.keysQuery.fetchStatus).toBe('idle');
    expect(requestCount).toBe(0);
  });

  it('supports distinct enabled and includeStatus flags', async () => {
    let requestCount = 0;
    server.use(
      http.get(`${API_BASE}/keys`, () => {
        requestCount += 1;
        return HttpResponse.json(SAMPLE_KEYS);
      }),
    );
    const { wrapper } = createWrapper();

    // enabled=false suppresses /keys, while includeStatus=true still builds keysQueryStatus
    const { result, rerender } = renderHook(
      ({ enabled, includeStatus }: { enabled: boolean; includeStatus: boolean }) =>
        useTokenizationKeyPicker({ enabled, includeStatus }),
      {
        initialProps: { enabled: false, includeStatus: true },
        wrapper,
      },
    );

    expect(requestCount).toBe(0);
    expect(result.current.tokenizationKeys).toEqual([]);
    expect(result.current.keysQueryStatus?.isLoading).toBe(false);
    expect(result.current.keysQueryStatus?.error).toBeNull();
    expect(result.current.keysQueryStatus?.isFetching).toBe(false);
    expect(typeof result.current.keysQueryStatus?.onRetry).toBe('function');

    // enabled=true fetches /keys and filters tokenizationKeys, while includeStatus=false omits keysQueryStatus
    rerender({ enabled: true, includeStatus: false });

    await waitFor(() => {
      expect(result.current.keysQuery.isSuccess).toBe(true);
    });

    expect(requestCount).toBe(1);
    expect(result.current.tokenizationKeys.map((k) => k.name)).toEqual([
      'patient-token-key',
      'member-token-key',
    ]);
    expect(result.current.keysQueryStatus).toBeUndefined();
  });

  it('exposes query error and forwards keysQueryStatus.onRetry to refetch keys', async () => {
    let attempt = 0;
    server.use(
      http.get(`${API_BASE}/keys`, () => {
        attempt += 1;
        if (attempt === 1) {
          return HttpResponse.json(
            { message: 'Key store temporarily unavailable' },
            { status: 503 },
          );
        }
        return HttpResponse.json(SAMPLE_KEYS);
      }),
    );
    const { wrapper } = createWrapper();

    const { result } = renderHook(() => useTokenizationKeyPicker({ enabled: true }), { wrapper });

    await waitFor(() => {
      expect(result.current.keysQuery.isError).toBe(true);
    });

    expect(result.current.keysQueryStatus?.error).toBeTruthy();
    expect(result.current.tokenizationKeys).toEqual([]);

    act(() => {
      result.current.keysQueryStatus?.onRetry?.();
    });

    await waitFor(() => {
      expect(result.current.keysQuery.isSuccess).toBe(true);
    });

    expect(attempt).toBe(2);
    expect(result.current.keysQueryStatus?.error).toBeNull();
    expect(result.current.tokenizationKeys.map((k) => k.name)).toEqual([
      'patient-token-key',
      'member-token-key',
    ]);
  });
});
