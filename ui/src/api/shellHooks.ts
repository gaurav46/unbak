import { useQuery } from '@tanstack/react-query';
import { useRealtimeConnectionState } from '../context/RealtimeContext';
import { apiCall } from './client';

const SYSTEM_STATUS_ACTIVE_POLL_MS = 10_000;
const SYSTEM_STATUS_FALLBACK_POLL_MS = 30_000;

export function useSystemStatus(options?: { enabled?: boolean; active?: boolean }) {
  const connectionState = useRealtimeConnectionState();
  const isActive = options?.active ?? false;
  const refetchInterval = isActive
    ? SYSTEM_STATUS_ACTIVE_POLL_MS
    : connectionState === 'connected'
      ? false
      : SYSTEM_STATUS_FALLBACK_POLL_MS;
  return useQuery({
    queryKey: ['system', 'status'],
    enabled: options?.enabled ?? true,
    staleTime: isActive ? 5_000 : 15_000,
    refetchInterval,
    queryFn: ({ signal }) => apiCall('get', '/system/status', { signal }),
  });
}

export function useSystemWorkers(options?: { enabled?: boolean; active?: boolean }) {
  const connectionState = useRealtimeConnectionState();
  const isActive = options?.active ?? false;
  const refetchInterval = isActive
    ? SYSTEM_STATUS_ACTIVE_POLL_MS
    : connectionState === 'connected'
      ? false
      : SYSTEM_STATUS_FALLBACK_POLL_MS;
  return useQuery({
    queryKey: ['system', 'workers'],
    enabled: options?.enabled ?? true,
    staleTime: isActive ? 5_000 : 10_000,
    refetchInterval,
    queryFn: ({ signal }) => apiCall('get', '/system/workers', { signal }),
  });
}

export interface SchemaChangesSummaryParams {
  connection_id?: string | null;
  enabled?: boolean;
}

export function useSchemaChangesSummary(params: SchemaChangesSummaryParams = {}) {
  const { connection_id, enabled = true } = params;
  return useQuery({
    queryKey: [
      'schema-changes',
      'summary',
      {
        connection_id: connection_id ?? null,
      },
    ],
    enabled,
    queryFn: ({ signal }) =>
      apiCall('get', '/schema-changes/summary', {
        query: {
          ...(connection_id ? { connection_id } : {}),
        },
        signal,
      }),
  });
}

export function useWorkspaces(options?: { includeArchived?: boolean; enabled?: boolean }) {
  const includeArchived = options?.includeArchived ?? false;
  return useQuery({
    queryKey: ['workspaces', { includeArchived }],
    enabled: options?.enabled ?? true,
    staleTime: 15_000,
    queryFn: ({ signal }) =>
      apiCall('get', '/workspaces', {
        query: includeArchived ? { include_archived: true } : undefined,
        signal,
      }),
  });
}
