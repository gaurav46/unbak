import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiClientError } from '../api/client';
import { previewPolicyColumns } from '../api/hooks';
import type {
  PolicyColumnRule,
  PolicyPreviewRequest,
  PolicyPreviewResponse,
  PolicyTableRule,
} from '../api/types';
import { buildPreviewTableRule } from '../lib/previewTableRule';
import { PREVIEW_DEBOUNCE_MS } from './useColumnPreview';

export const MAX_PREVIEW_COLUMNS = 64;
const INVALID_ROW_FILTER_ERROR_CODE = 'invalid_row_filter';

export type TablePreviewStatus = 'live' | 'updating' | 'error';

export interface ColumnWindowInfo {
  /** 0-based inclusive start index into `tableRule.columns`. */
  startIndex: number;
  /** 0-based exclusive end index into `tableRule.columns`. */
  endIndex: number;
  /** Total allow-listed columns in `tableRule.columns`. */
  totalColumns: number;
  /** 0-based active window index. */
  windowIndex: number;
  /** Total number of 64-column windows. */
  windowCount: number;
  /** Whether a previous window exists. */
  hasPrevious: boolean;
  /** Whether a next window exists. */
  hasNext: boolean;
}

export interface UseTablePreviewOptions {
  policyId: string;
  snapshotId: string | null;
  tableRule: PolicyTableRule;
  rowFilter: string;
  windowIndex?: number;
  enabled?: boolean;
  useUnmasked?: boolean;
  reason?: string | null;
}

export interface UseTablePreviewResult {
  preview: PolicyPreviewResponse | null;
  /** Active 64-column slice of `tableRule.columns` matching the current preview request. */
  visibleColumns: readonly PolicyColumnRule[];
  /** Metadata describing the active 64-column window. */
  columnWindow: ColumnWindowInfo;
  /** Non-filter request error (column rule validation, auth, server, or network error). */
  error: unknown;
  /** Typed `invalid_row_filter` error for `rowFilter`; last valid `preview` is preserved. */
  filterError: unknown;
  isLoading: boolean;
  /** True when the displayed `preview` is retained from an earlier request after an error. */
  isStale: boolean;
  /** Live preview health for status indicators and docked rule drawers. */
  status: TablePreviewStatus;
  retry: () => void;
}

interface TablePreviewFetchState {
  key: string | null;
  scopeKey: string | null;
  data: PolicyPreviewResponse | null;
  error: unknown;
  filterError: unknown;
}

function isInvalidRowFilterError(error: unknown): boolean {
  return error instanceof ApiClientError && error.code === INVALID_ROW_FILTER_ERROR_CODE;
}

/**
 * Debounced multi-column row-aligned table preview hook backed by `previewPolicyColumns`.
 * Routes only typed `invalid_row_filter` failures to `filterError`, preserves the last valid
 * `preview` payload across transient errors, and slices requests into 64-column windows to
 * honor the backend `MAX_PREVIEW_COLUMNS` DoS bound.
 */
export function useTablePreview({
  policyId,
  snapshotId,
  tableRule,
  rowFilter,
  windowIndex = 0,
  enabled = true,
  useUnmasked = false,
  reason = null,
}: UseTablePreviewOptions): UseTablePreviewResult {
  const [retryToken, setRetryToken] = useState(0);
  const [fetchState, setFetchState] = useState<TablePreviewFetchState>({
    key: null,
    scopeKey: null,
    data: null,
    error: null,
    filterError: null,
  });

  const retry = useCallback(() => {
    setRetryToken((n) => n + 1);
  }, []);

  const trimmedFilter = rowFilter.trim();

  const totalColumns = tableRule.columns.length;
  const windowCount = totalColumns > 0 ? Math.ceil(totalColumns / MAX_PREVIEW_COLUMNS) : 0;
  const safeWindowIndex =
    windowCount > 0 ? Math.min(Math.max(0, Math.floor(windowIndex)), windowCount - 1) : 0;
  const startIndex = safeWindowIndex * MAX_PREVIEW_COLUMNS;
  const endIndex = Math.min(startIndex + MAX_PREVIEW_COLUMNS, totalColumns);

  const visibleColumns = useMemo(
    () => tableRule.columns.slice(startIndex, endIndex),
    [tableRule.columns, startIndex, endIndex],
  );

  const columnWindow = useMemo<ColumnWindowInfo>(
    () => ({
      startIndex,
      endIndex,
      totalColumns,
      windowIndex: safeWindowIndex,
      windowCount,
      hasPrevious: safeWindowIndex > 0,
      hasNext: safeWindowIndex + 1 < windowCount,
    }),
    [startIndex, endIndex, totalColumns, safeWindowIndex, windowCount],
  );

  const baseTableRule = useMemo(
    () =>
      buildPreviewTableRule(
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
        visibleColumns,
      ),
    [
      tableRule.schema_name,
      tableRule.table_name,
      tableRule.mode,
      tableRule.incremental,
      tableRule.entity_type,
      tableRule.entity_key_column,
      tableRule.where_filter,
      visibleColumns,
      tableRule.rows,
    ],
  );

  const hasColumns = baseTableRule.columns.length > 0;
  const effectiveEnabled = enabled && hasColumns;
  const tableScopeKey = `${policyId}\0${baseTableRule.schema_name}\0${baseTableRule.table_name}`;

  const baseRuleKey = useMemo(
    () =>
      JSON.stringify({
        policyId,
        table_rule: baseTableRule,
        snapshot_id: snapshotId,
        use_unmasked: useUnmasked,
        reason,
        retryToken,
      }),
    [policyId, baseTableRule, snapshotId, useUnmasked, reason, retryToken],
  );

  const requestKey = `${baseRuleKey}\0${trimmedFilter}`;

  useEffect(() => {
    if (!effectiveEnabled) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const requestPayload: PolicyPreviewRequest = {
        table_rule: baseTableRule,
        snapshot_id: snapshotId,
        column: null,
        row_filter: trimmedFilter.length > 0 ? trimmedFilter : null,
        use_unmasked: useUnmasked,
        reason,
      };
      void previewPolicyColumns(policyId, requestPayload, controller.signal)
        .then((response) => {
          if (controller.signal.aborted) return;
          setFetchState({
            key: requestKey,
            scopeKey: tableScopeKey,
            data: response,
            error: null,
            filterError: null,
          });
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          const isFilterErr = isInvalidRowFilterError(err);
          setFetchState((prev) => {
            const canRetainData = prev.data !== null && prev.scopeKey === tableScopeKey;
            return {
              key: requestKey,
              scopeKey: tableScopeKey,
              data: canRetainData ? prev.data : null,
              error: isFilterErr ? null : err,
              filterError: isFilterErr ? err : null,
            };
          });
        });
    }, PREVIEW_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    effectiveEnabled,
    policyId,
    baseTableRule,
    snapshotId,
    trimmedFilter,
    useUnmasked,
    reason,
    requestKey,
    tableScopeKey,
  ]);

  const preview =
    hasColumns && fetchState.data !== null && fetchState.scopeKey === tableScopeKey
      ? fetchState.data
      : null;
  const error = hasColumns ? fetchState.error : null;
  const filterError = hasColumns ? fetchState.filterError : null;
  const isLoading = effectiveEnabled && fetchState.key !== requestKey;
  const hasError = Boolean(error) || Boolean(filterError);
  const isStale = preview !== null && hasError;
  const status: TablePreviewStatus = isLoading ? 'updating' : hasError ? 'error' : 'live';

  return {
    preview,
    visibleColumns,
    columnWindow,
    error,
    filterError,
    isLoading,
    isStale,
    status,
    retry,
  };
}
