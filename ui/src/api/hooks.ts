import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiRequest } from './client';
import type {
  ApprovalDecisionRequest,
  ApprovalItem,
  BackupSnapshot,
  BulkReviewRequest,
  BulkReviewResponse,
  CatalogColumn,
  CatalogTable,
  ClassificationSuggestion,
  ComplianceReport,
  Connection,
  CreateConnectionRequest,
  CreateSinkRequest,
  DryRunPlan,
  MaskedPreviewRequest,
  MaskedPreviewResponse,
  Pipeline,
  PipelineRun,
  PolicySummary,
  PolicyVersion,
  Sink,
  UnmaskSampleRequest,
  UnmaskSampleResponse,
  UpdatePolicyVersionRequest,
} from './types';

export function useConnections() {
  return useQuery({
    queryKey: ['connections'],
    queryFn: () => apiRequest<Connection[]>('/api/v1/connections'),
  });
}

export function useCreateConnection() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: CreateConnectionRequest) =>
      apiRequest<Connection>('/api/v1/connections', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['connections'] });
    },
  });
}

export function useSinks() {
  return useQuery({
    queryKey: ['sinks'],
    queryFn: () => apiRequest<Sink[]>('/api/v1/sinks'),
  });
}

export function useCreateSink() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: CreateSinkRequest) =>
      apiRequest<Sink>('/api/v1/sinks', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['sinks'] });
    },
  });
}

export function useSnapshots() {
  return useQuery({
    queryKey: ['snapshots'],
    queryFn: () => apiRequest<BackupSnapshot[]>('/api/v1/snapshots'),
  });
}

export function useCatalogTables(snapshotId: string | null) {
  return useQuery({
    queryKey: ['catalog', snapshotId, 'tables'],
    enabled: Boolean(snapshotId),
    queryFn: () =>
      apiRequest<CatalogTable[]>(
        `/api/v1/snapshots/${encodeURIComponent(snapshotId ?? '')}/catalog/tables`,
      ),
  });
}

export function useCatalogColumns(snapshotId: string | null, tableId: string | null) {
  return useQuery({
    queryKey: ['catalog', snapshotId, 'tables', tableId, 'columns'],
    enabled: Boolean(snapshotId && tableId),
    queryFn: () =>
      apiRequest<CatalogColumn[]>(
        `/api/v1/snapshots/${encodeURIComponent(snapshotId ?? '')}/catalog/tables/${encodeURIComponent(tableId ?? '')}/columns`,
      ),
  });
}

export function useClassificationSuggestions() {
  return useQuery({
    queryKey: ['classifications', 'suggestions'],
    queryFn: () => apiRequest<ClassificationSuggestion[]>('/api/v1/classifications/suggestions'),
  });
}

export function useBulkReviewSuggestions() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: BulkReviewRequest) =>
      apiRequest<BulkReviewResponse>('/api/v1/classifications/suggestions/bulk-review', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['classifications', 'suggestions'] });
      void queryClient.invalidateQueries({ queryKey: ['catalog'] });
    },
  });
}

export function useUnmaskSample() {
  return useMutation({
    mutationFn: ({ suggestionId, body }: { suggestionId: string; body: UnmaskSampleRequest }) =>
      apiRequest<UnmaskSampleResponse>(
        `/api/v1/classifications/suggestions/${encodeURIComponent(suggestionId)}/unmask`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      ),
  });
}

export function usePolicies() {
  return useQuery({
    queryKey: ['policies'],
    queryFn: () => apiRequest<PolicySummary[]>('/api/v1/policies'),
  });
}

export function usePolicyVersion(policyId: string | null, versionId: string | null) {
  return useQuery({
    queryKey: ['policies', policyId, 'versions', versionId],
    enabled: Boolean(policyId && versionId),
    queryFn: () =>
      apiRequest<PolicyVersion>(
        `/api/v1/policies/${encodeURIComponent(policyId ?? '')}/versions/${encodeURIComponent(versionId ?? '')}`,
      ),
  });
}

export function useUpdatePolicyVersion(policyId: string, versionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: UpdatePolicyVersionRequest) =>
      apiRequest<PolicyVersion>(
        `/api/v1/policies/${encodeURIComponent(policyId)}/versions/${encodeURIComponent(versionId)}`,
        {
          method: 'PUT',
          body: JSON.stringify(payload),
        },
      ),
    onSuccess: (updated) => {
      queryClient.setQueryData(['policies', policyId, 'versions', versionId], updated);
      void queryClient.invalidateQueries({ queryKey: ['policies'] });
    },
  });
}

export function useSubmitPolicyForApproval(policyId: string, versionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiRequest<PolicyVersion>(
        `/api/v1/policies/${encodeURIComponent(policyId)}/versions/${encodeURIComponent(versionId)}/submit`,
        {
          method: 'POST',
        },
      ),
    onSuccess: (updated) => {
      queryClient.setQueryData(['policies', policyId, 'versions', versionId], updated);
      void queryClient.invalidateQueries({ queryKey: ['policies'] });
      void queryClient.invalidateQueries({ queryKey: ['approvals'] });
    },
  });
}

export function usePolicyMaskedPreview(policyId: string, versionId: string) {
  return useMutation({
    mutationFn: (payload: MaskedPreviewRequest) =>
      apiRequest<MaskedPreviewResponse>(
        `/api/v1/policies/${encodeURIComponent(policyId)}/versions/${encodeURIComponent(versionId)}/preview`,
        {
          method: 'POST',
          body: JSON.stringify(payload),
        },
      ),
  });
}

export function useApprovals(roleKey: string) {
  return useQuery({
    queryKey: ['approvals', roleKey],
    queryFn: () => apiRequest<ApprovalItem[]>('/api/v1/approvals'),
  });
}

export function useSubmitApprovalDecision() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      policyId,
      versionId,
      payload,
    }: {
      policyId: string;
      versionId: string;
      payload: ApprovalDecisionRequest;
    }) =>
      apiRequest<ApprovalItem>(
        `/api/v1/policies/${encodeURIComponent(policyId)}/versions/${encodeURIComponent(versionId)}/decisions`,
        {
          method: 'POST',
          body: JSON.stringify(payload),
        },
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['approvals'] });
      void queryClient.invalidateQueries({ queryKey: ['policies'] });
    },
  });
}

export function usePipelines() {
  return useQuery({
    queryKey: ['pipelines'],
    queryFn: () => apiRequest<Pipeline[]>('/api/v1/pipelines'),
  });
}

export function useDryRunPipeline() {
  return useMutation({
    mutationFn: (pipelineId: string) =>
      apiRequest<DryRunPlan>(`/api/v1/pipelines/${encodeURIComponent(pipelineId)}/dry-run`, {
        method: 'POST',
      }),
  });
}

export function useTriggerPipelineRun() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (pipelineId: string) =>
      apiRequest<PipelineRun>(`/api/v1/pipelines/${encodeURIComponent(pipelineId)}/runs`, {
        method: 'POST',
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['runs'] });
    },
  });
}

export function useRuns() {
  return useQuery({
    queryKey: ['runs'],
    queryFn: () => apiRequest<PipelineRun[]>('/api/v1/runs'),
  });
}

export function useComplianceReport(runId: string | null) {
  return useQuery({
    queryKey: ['runs', runId, 'compliance-report'],
    enabled: Boolean(runId),
    queryFn: () =>
      apiRequest<ComplianceReport>(
        `/api/v1/runs/${encodeURIComponent(runId ?? '')}/compliance-report`,
      ),
  });
}
