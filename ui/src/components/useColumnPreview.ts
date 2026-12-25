import { useCallback, useEffect, useMemo, useState } from 'react';
import { previewPolicyColumns } from '../api/hooks';
import type {
  ColumnPreviewResult,
  PolicyColumnRule,
  PolicyPreviewRequest,
  PolicyPreviewResponse,
  PolicyTableRule,
} from '../api/types';

export const PREVIEW_DEBOUNCE_MS = 250;

export interface UseColumnPreviewOptions {
  policyId: string;
  snapshotId: string | null;
  tableRule: PolicyTableRule;
  columnRule: PolicyColumnRule;
  /** Optional sibling + active columns sharing a `fake` link_group to preview together. */
  linkedColumns?: readonly PolicyColumnRule[];
  /** Optional 0-based index into `tableRule.rows` to preview a conditional column override. */
  rowRuleIndex?: number | null;
  enabled?: boolean;
  useUnmasked?: boolean;
  reason?: string | null;
}

export interface UseColumnPreviewResult {
  preview: PolicyPreviewResponse | null;
  columnResult: ColumnPreviewResult | null;
  error: unknown;
  isLoading: boolean;
  retry: () => void;
}

interface PreviewFetchState {
  key: string | null;
  data: PolicyPreviewResponse | null;
  error: unknown;
}

/**
 * Debounced column preview fetch lifecycle backed by `previewPolicyColumns` with
 * `AbortController` cancellation, stale-response guarding, and manual retry support.
 */
export function useColumnPreview({
  policyId,
  snapshotId,
  tableRule,
  columnRule,
  linkedColumns,
  rowRuleIndex = null,
  enabled = true,
  useUnmasked = false,
  reason = null,
}: UseColumnPreviewOptions): UseColumnPreviewResult {
  const [retryToken, setRetryToken] = useState(0);
  const [fetchState, setFetchState] = useState<PreviewFetchState>({
    key: null,
    data: null,
    error: null,
  });

  const retry = useCallback(() => {
    setRetryToken((n) => n + 1);
  }, []);

  const hasLinkedGroup = Boolean(linkedColumns && linkedColumns.length > 1);
  const hasRowRuleIndex = rowRuleIndex !== null && rowRuleIndex !== undefined;
  const requestPayload: PolicyPreviewRequest = useMemo(() => {
    let columns: PolicyColumnRule[];
    if (hasLinkedGroup && linkedColumns) {
      columns = [...linkedColumns];
    } else if (hasRowRuleIndex) {
      const baseCols = tableRule.columns.slice(0, 64);
      const hasTarget = baseCols.some((c) => c.column === columnRule.column);
      columns = hasTarget ? baseCols : [...baseCols.slice(0, 63), columnRule];
    } else {
      columns = [columnRule];
    }
    return {
      table_rule: {
        schema_name: tableRule.schema_name,
        table_name: tableRule.table_name,
        entity_type: tableRule.entity_type ?? null,
        entity_key_column: tableRule.entity_key_column ?? null,
        columns,
        rows: tableRule.rows ?? [],
      },
      snapshot_id: snapshotId,
      column: hasLinkedGroup ? null : columnRule.column,
      ...(hasRowRuleIndex ? { row_rule_index: rowRuleIndex } : {}),
      use_unmasked: useUnmasked,
      reason,
    };
  }, [
    tableRule.schema_name,
    tableRule.table_name,
    tableRule.entity_type,
    tableRule.entity_key_column,
    tableRule.columns,
    tableRule.rows,
    hasLinkedGroup,
    hasRowRuleIndex,
    rowRuleIndex,
    linkedColumns,
    columnRule,
    snapshotId,
    useUnmasked,
    reason,
  ]);

  const requestKey = useMemo(
    () => (enabled ? JSON.stringify({ policyId, requestPayload, retryToken }) : ''),
    [enabled, policyId, requestPayload, retryToken],
  );

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void previewPolicyColumns(policyId, requestPayload, controller.signal)
        .then((response) => {
          if (controller.signal.aborted) return;
          setFetchState({ key: requestKey, data: response, error: null });
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          setFetchState({ key: requestKey, data: null, error: err });
        });
    }, PREVIEW_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [enabled, policyId, requestPayload, requestKey]);

  const isLoading = enabled && fetchState.key !== requestKey;
  const preview = fetchState.data;
  const columnResult =
    preview?.columns.find((c) => c.column === columnRule.column) ?? preview?.columns[0] ?? null;

  return {
    preview,
    columnResult,
    error: fetchState.error,
    isLoading,
    retry,
  };
}
