import { useCallback, useEffect, useMemo, useState } from 'react';
import { previewPolicyColumns } from '../api/hooks';
import type { PolicyPreviewRequest, PolicyPreviewResponse, PolicyTableRule } from '../api/types';
import { PREVIEW_DEBOUNCE_MS } from './useColumnPreview';

export interface UseTablePreviewOptions {
  policyId: string;
  snapshotId: string | null;
  tableRule: PolicyTableRule;
  rowFilter: string;
  enabled?: boolean;
  useUnmasked?: boolean;
  reason?: string | null;
}

export interface UseTablePreviewResult {
  preview: PolicyPreviewResponse | null;
  /** General request error when no prior valid preview can be shown. */
  error: unknown;
  /** Predicate validation error when `rowFilter` is invalid; last valid `preview` is preserved. */
  filterError: unknown;
  isLoading: boolean;
  retry: () => void;
}

interface TablePreviewFetchState {
  key: string | null;
  data: PolicyPreviewResponse | null;
  error: unknown;
  filterError: unknown;
}

/**
 * Debounced multi-column row-aligned table preview hook backed by `previewPolicyColumns`.
 * Preserves the last valid preview when a `row_filter` predicate fails validation so
 * data stewards can refine expressions without losing sight of the sample grid.
 */
export function useTablePreview({
  policyId,
  snapshotId,
  tableRule,
  rowFilter,
  enabled = true,
  useUnmasked = false,
  reason = null,
}: UseTablePreviewOptions): UseTablePreviewResult {
  const [retryToken, setRetryToken] = useState(0);
  const [fetchState, setFetchState] = useState<TablePreviewFetchState>({
    key: null,
    data: null,
    error: null,
    filterError: null,
  });

  const retry = useCallback(() => {
    setRetryToken((n) => n + 1);
  }, []);

  const trimmedFilter = rowFilter.trim();

  const requestPayload: PolicyPreviewRequest = useMemo(
    () => ({
      table_rule: {
        schema_name: tableRule.schema_name,
        table_name: tableRule.table_name,
        entity_type: tableRule.entity_type ?? null,
        entity_key_column: tableRule.entity_key_column ?? null,
        columns: tableRule.columns.slice(0, 64),
        rows: tableRule.rows ?? [],
      },
      snapshot_id: snapshotId,
      column: null,
      row_filter: trimmedFilter.length > 0 ? trimmedFilter : null,
      use_unmasked: useUnmasked,
      reason,
    }),
    [
      tableRule.schema_name,
      tableRule.table_name,
      tableRule.entity_type,
      tableRule.entity_key_column,
      tableRule.columns,
      tableRule.rows,
      snapshotId,
      trimmedFilter,
      useUnmasked,
      reason,
    ],
  );

  const hasColumns = requestPayload.table_rule.columns.length > 0;
  const effectiveEnabled = enabled && hasColumns;

  const requestKey = useMemo(
    () => JSON.stringify({ policyId, requestPayload, retryToken }),
    [policyId, requestPayload, retryToken],
  );

  useEffect(() => {
    if (!effectiveEnabled) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void previewPolicyColumns(policyId, requestPayload, controller.signal)
        .then((response) => {
          if (controller.signal.aborted) return;
          setFetchState({
            key: requestKey,
            data: response,
            error: null,
            filterError: null,
          });
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          setFetchState((prev) => {
            if (trimmedFilter.length > 0 && prev.data !== null) {
              return {
                key: requestKey,
                data: prev.data,
                error: null,
                filterError: err,
              };
            }
            return {
              key: requestKey,
              data: trimmedFilter.length > 0 ? prev.data : null,
              error: trimmedFilter.length > 0 ? null : err,
              filterError: trimmedFilter.length > 0 ? err : null,
            };
          });
        });
    }, PREVIEW_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [effectiveEnabled, policyId, requestPayload, requestKey, trimmedFilter]);

  const isLoading = effectiveEnabled && fetchState.key !== requestKey;

  return {
    preview: hasColumns ? fetchState.data : null,
    error: hasColumns ? fetchState.error : null,
    filterError: hasColumns ? fetchState.filterError : null,
    isLoading,
    retry,
  };
}
