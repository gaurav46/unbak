import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { previewPolicyColumns } from '../api/hooks';
import type {
  ColumnPreviewResult,
  PolicyColumnRule,
  PolicyPreviewRequest,
  PolicyPreviewResponse,
  PolicyTableRule,
} from '../api/types';
import { buildPreviewTableRule } from '../lib/previewTableRule';

export const PREVIEW_DEBOUNCE_MS = 250;

export interface UseColumnPreviewOptions {
  policyId: string;
  snapshotId: string | null;
  tableRule: PolicyTableRule;
  columnRule: PolicyColumnRule;
  /** Optional sibling + active columns sharing a `fake` link_group to preview together. */
  linkedColumns?: readonly PolicyColumnRule[];
  /**
   * When `true`, include all columns from `tableRule.columns` with `columnRule` patched in place
   * so sibling dependencies resolve during preview.
   */
  includeSiblingColumns?: boolean;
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
  isFetching: boolean;
  isCurrent: boolean;
  retry: () => void;
  refreshNow: () => void;
}

interface PreviewFetchState {
  settledKey: string | null;
  fetchingKey: string | null;
  data: PolicyPreviewResponse | null;
  error: unknown;
}

/**
 * Debounced column preview fetch lifecycle backed by `previewPolicyColumns` with
 * `AbortController` cancellation, stale-response guarding, and manual retry/refresh support.
 */
export function useColumnPreview({
  policyId,
  snapshotId,
  tableRule,
  columnRule,
  linkedColumns,
  includeSiblingColumns = false,
  rowRuleIndex = null,
  enabled = true,
  useUnmasked = false,
  reason = null,
}: UseColumnPreviewOptions): UseColumnPreviewResult {
  const [retryToken, setRetryToken] = useState(0);
  const [fetchState, setFetchState] = useState<PreviewFetchState>({
    settledKey: null,
    fetchingKey: null,
    data: null,
    error: null,
  });

  const debounceTimerRef = useRef<number | null>(null);
  const activeControllerRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);

  const retry = useCallback(() => {
    setRetryToken((n) => n + 1);
  }, []);

  const hasLinkedGroup = Boolean(linkedColumns && linkedColumns.length > 1);
  const hasRowRuleIndex = rowRuleIndex !== null && rowRuleIndex !== undefined;
  const requestPayload: PolicyPreviewRequest = useMemo(() => {
    let columns: PolicyColumnRule[];
    if (hasLinkedGroup && linkedColumns) {
      columns = [...linkedColumns];
    } else if (includeSiblingColumns) {
      let patched = false;
      columns = tableRule.columns.map((c) => {
        if (c.column === columnRule.column) {
          patched = true;
          return columnRule;
        }
        return c;
      });
      if (!patched) {
        columns = [...columns, columnRule];
      }
    } else if (hasRowRuleIndex) {
      const baseCols = tableRule.columns.slice(0, 64);
      const hasTarget = baseCols.some((c) => c.column === columnRule.column);
      columns = hasTarget ? baseCols : [...baseCols.slice(0, 63), columnRule];
    } else {
      columns = [columnRule];
    }
    return {
      table_rule: buildPreviewTableRule(
        {
          schema_name: tableRule.schema_name,
          table_name: tableRule.table_name,
          mode: tableRule.mode,
          incremental: tableRule.incremental,
          entity_type: tableRule.entity_type,
          entity_key_column: tableRule.entity_key_column,
          where_filter: tableRule.where_filter,
          rows: tableRule.rows,
        },
        columns,
      ),
      snapshot_id: snapshotId,
      column: hasLinkedGroup ? null : columnRule.column,
      ...(hasRowRuleIndex ? { row_rule_index: rowRuleIndex } : {}),
      use_unmasked: useUnmasked,
      reason,
    };
  }, [
    tableRule.schema_name,
    tableRule.table_name,
    tableRule.mode,
    tableRule.incremental,
    tableRule.entity_type,
    tableRule.entity_key_column,
    tableRule.where_filter,
    tableRule.columns,
    tableRule.rows,
    hasLinkedGroup,
    includeSiblingColumns,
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

  const requestPayloadRef = useRef(requestPayload);
  useEffect(() => {
    requestPayloadRef.current = requestPayload;
  }, [requestPayload]);

  const cancelActivePreview = useCallback((): boolean => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (activeControllerRef.current !== null) {
      activeControllerRef.current.abort();
      activeControllerRef.current = null;
      return true;
    }
    return false;
  }, []);

  const executeFetch = useCallback(
    (key: string, payload: PolicyPreviewRequest) => {
      cancelActivePreview();
      const controller = new AbortController();
      activeControllerRef.current = controller;
      const seq = ++requestSeqRef.current;

      setFetchState((prev) => ({
        ...prev,
        settledKey: prev.settledKey === key ? null : prev.settledKey,
        fetchingKey: key,
        error: null,
      }));

      void previewPolicyColumns(policyId, payload, controller.signal)
        .then((response) => {
          if (controller.signal.aborted || seq !== requestSeqRef.current) return;
          if (activeControllerRef.current === controller) {
            activeControllerRef.current = null;
          }
          setFetchState({
            settledKey: key,
            fetchingKey: null,
            data: response,
            error: null,
          });
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted || seq !== requestSeqRef.current) return;
          if (activeControllerRef.current === controller) {
            activeControllerRef.current = null;
          }
          setFetchState({
            settledKey: key,
            fetchingKey: null,
            data: null,
            error: err,
          });
        });
    },
    [cancelActivePreview, policyId],
  );

  useEffect(() => {
    if (!enabled) {
      cancelActivePreview();
      requestSeqRef.current += 1;
      return;
    }

    cancelActivePreview();
    requestSeqRef.current += 1;

    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      executeFetch(requestKey, requestPayloadRef.current);
    }, PREVIEW_DEBOUNCE_MS);

    return () => {
      const wasFetching = cancelActivePreview();
      requestSeqRef.current += 1;
      if (wasFetching) {
        setFetchState((prev) =>
          prev.fetchingKey === null ? prev : { ...prev, fetchingKey: null },
        );
      }
    };
  }, [enabled, requestKey, cancelActivePreview, executeFetch]);

  const refreshNow = useCallback(() => {
    if (!enabled) return;
    executeFetch(requestKey, requestPayload);
  }, [enabled, requestKey, requestPayload, executeFetch]);

  const isFetching = enabled && fetchState.fetchingKey === requestKey;
  const isCurrent =
    enabled && fetchState.fetchingKey === null && fetchState.settledKey === requestKey;
  const isLoading = enabled && !isCurrent;
  const preview = fetchState.data;
  const columnResult =
    preview?.columns.find((c) => c.column === columnRule.column) ?? preview?.columns[0] ?? null;

  return {
    preview,
    columnResult,
    error: fetchState.error,
    isLoading,
    isFetching,
    isCurrent,
    retry,
    refreshNow,
  };
}
