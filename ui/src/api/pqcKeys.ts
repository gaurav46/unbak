import { useQuery } from '@tanstack/react-query';
import { apiCall } from './client';

export interface UsePqcKeysOptions {
  enabled?: boolean;
  refetchOnWindowFocus?: boolean;
  retry?: boolean | number;
}

export function usePqcKeys(options?: UsePqcKeysOptions) {
  return useQuery({
    queryKey: ['crypto', 'pqc-keys'],
    queryFn: ({ signal }) => apiCall('get', '/crypto/pqc-keys', { signal }),
    enabled: options?.enabled ?? true,
    staleTime: 60_000,
    ...(options?.refetchOnWindowFocus !== undefined
      ? { refetchOnWindowFocus: options.refetchOnWindowFocus }
      : {}),
    ...(options?.retry !== undefined ? { retry: options.retry } : {}),
  });
}
