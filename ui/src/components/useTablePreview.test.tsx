import { act, renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { API_BASE, ApiClientError } from '../api/client';
import type { PolicyColumnRule, PolicyPreviewResponse, PolicyTableRule } from '../api/types';
import { POLICY_CLINICAL } from '../mocks/data';
import { server } from '../mocks/server';
import { MAX_PREVIEW_COLUMNS, useTablePreview } from './useTablePreview';

function makeTableRule(colCount: number): PolicyTableRule {
  const columns: PolicyColumnRule[] = Array.from({ length: colCount }, (_, i) => ({
    column: `col_${i}`,
    action: 'keep',
    classification: 'public',
    key_name: null,
    transform_params: null,
  }));
  return {
    schema_name: 'dbo',
    table_name: 'Patients',
    entity_type: null,
    entity_key_column: null,
    columns,
    rows: [],
  };
}

function makePreviewResponse(columns: readonly PolicyColumnRule[]): PolicyPreviewResponse {
  const cells: PolicyPreviewResponse['rows'][number]['cells'] = {};
  for (const col of columns) {
    cells[col.column] = {
      input: `in_${col.column}`,
      output: `out_${col.column}`,
      dropped: false,
      overridden: false,
    };
  }
  return {
    policy_id: POLICY_CLINICAL,
    snapshot_id: null,
    schema_name: 'dbo',
    table_name: 'Patients',
    sample_source: 'catalog_masked',
    total_cached_rows: 1,
    matched_rows: 1,
    audit_entry_id: null,
    columns: columns.map((col) => ({
      column: col.column,
      action: col.action,
      classification: col.classification ?? null,
      dropped: false,
      key_name: col.key_name ?? null,
      logical_type: 'string',
      sample_source: 'catalog_masked',
      samples: [],
      warnings: [],
    })),
    rows: [{ row_index: 0, excluded: false, cells }],
  };
}

describe('useTablePreview', () => {
  it('routes only invalid_row_filter to filterError and routes 422/403/500 errors to error while preserving stale preview', async () => {
    const tableRule = makeTableRule(3);
    let mode: 'ok' | 'invalid_row_filter' | 'validation_error' | 'forbidden' | 'server_error' =
      'ok';

    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, () => {
        if (mode === 'invalid_row_filter') {
          return HttpResponse.json(
            {
              error: {
                code: 'invalid_row_filter',
                message: 'invalid row filter: unterminated string',
              },
            },
            { status: 422 },
          );
        }
        if (mode === 'validation_error') {
          return HttpResponse.json(
            {
              error: {
                code: 'validation_error',
                message: 'validation error: column `col_0`: json_mask requires at least one rule',
              },
            },
            { status: 422 },
          );
        }
        if (mode === 'forbidden') {
          return HttpResponse.json(
            { error: { code: 'forbidden', message: 'access denied: missing samples:unmask' } },
            { status: 403 },
          );
        }
        if (mode === 'server_error') {
          return HttpResponse.json(
            { error: { code: 'internal_error', message: 'internal server error: preview failed' } },
            { status: 500 },
          );
        }
        return HttpResponse.json(makePreviewResponse(tableRule.columns));
      }),
    );

    const { result, rerender } = renderHook(
      ({ rowFilter }: { rowFilter: string }) =>
        useTablePreview({
          policyId: POLICY_CLINICAL,
          snapshotId: null,
          tableRule,
          rowFilter,
        }),
      { initialProps: { rowFilter: "col_0 = 'a'" } },
    );

    expect(result.current.status).toBe('updating');
    expect(result.current.isStale).toBe(false);

    await waitFor(() => {
      expect(result.current.status).toBe('live');
    });
    expect(result.current.preview).not.toBeNull();
    expect(result.current.isStale).toBe(false);

    // 1. Non-filter 422 error while rowFilter is non-empty -> routes to `error`, preserves `preview`, sets `isStale` & `status: 'error'`.
    mode = 'validation_error';
    act(() => {
      result.current.retry();
    });
    await waitFor(() => {
      expect(result.current.status).toBe('error');
    });
    expect(result.current.error).toBeInstanceOf(ApiClientError);
    expect(result.current.filterError).toBeNull();
    expect(result.current.preview).not.toBeNull();
    expect(result.current.isStale).toBe(true);

    // 2. 403 Forbidden while rowFilter is non-empty -> routes to `error`, not `filterError`.
    mode = 'forbidden';
    act(() => {
      result.current.retry();
    });
    await waitFor(() => {
      expect((result.current.error as ApiClientError | null)?.code).toBe('forbidden');
    });
    expect(result.current.filterError).toBeNull();
    expect(result.current.isStale).toBe(true);

    // 3. 500 Internal error while rowFilter is non-empty -> routes to `error`, not `filterError`.
    mode = 'server_error';
    act(() => {
      result.current.retry();
    });
    await waitFor(() => {
      expect((result.current.error as ApiClientError | null)?.status).toBe(500);
    });
    expect(result.current.filterError).toBeNull();
    expect(result.current.isStale).toBe(true);

    // 4. Typed invalid_row_filter -> routes to `filterError`, clears `error`, preserves `preview`.
    mode = 'invalid_row_filter';
    rerender({ rowFilter: "col_0 = 'unterminated" });
    await waitFor(() => {
      expect(result.current.filterError).toBeInstanceOf(ApiClientError);
    });
    expect((result.current.filterError as ApiClientError).code).toBe('invalid_row_filter');
    expect(result.current.error).toBeNull();
    expect(result.current.preview).not.toBeNull();
    expect(result.current.isStale).toBe(true);
    expect(result.current.status).toBe('error');

    // 5. Recovery restores live status and clears stale flag.
    mode = 'ok';
    rerender({ rowFilter: "col_0 = 'ok'" });
    await waitFor(() => {
      expect(result.current.status).toBe('live');
    });
    expect(result.current.error).toBeNull();
    expect(result.current.filterError).toBeNull();
    expect(result.current.isStale).toBe(false);
  });

  it('slices requests into 64-column windows and exposes columnWindow metadata', async () => {
    const tableRule = makeTableRule(75);
    const seenColumnCounts: number[] = [];
    const seenFirstColumns: string[] = [];

    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, async ({ request }) => {
        const body = (await request.json()) as { table_rule: PolicyTableRule };
        seenColumnCounts.push(body.table_rule.columns.length);
        seenFirstColumns.push(body.table_rule.columns[0]?.column ?? '');
        return HttpResponse.json(makePreviewResponse(body.table_rule.columns));
      }),
    );

    const { result, rerender } = renderHook(
      ({ windowIndex }: { windowIndex: number }) =>
        useTablePreview({
          policyId: POLICY_CLINICAL,
          snapshotId: null,
          tableRule,
          rowFilter: '',
          windowIndex,
        }),
      { initialProps: { windowIndex: 0 } },
    );

    expect(result.current.visibleColumns).toHaveLength(MAX_PREVIEW_COLUMNS);
    expect(result.current.columnWindow).toEqual({
      startIndex: 0,
      endIndex: 64,
      totalColumns: 75,
      windowIndex: 0,
      windowCount: 2,
      hasPrevious: false,
      hasNext: true,
    });

    await waitFor(() => {
      expect(result.current.status).toBe('live');
    });
    expect(seenColumnCounts).toEqual([64]);
    expect(seenFirstColumns).toEqual(['col_0']);

    // Advance to window 1 -> columns 65-75 (11 columns).
    rerender({ windowIndex: 1 });
    expect(result.current.visibleColumns).toHaveLength(11);
    expect(result.current.columnWindow).toEqual({
      startIndex: 64,
      endIndex: 75,
      totalColumns: 75,
      windowIndex: 1,
      windowCount: 2,
      hasPrevious: true,
      hasNext: false,
    });

    await waitFor(() => {
      expect(result.current.status).toBe('live');
    });
    expect(seenColumnCounts).toEqual([64, 11]);
    expect(seenFirstColumns).toEqual(['col_0', 'col_64']);
  });

  it('propagates trimmed tableRule.where_filter, omits it when blank, and refetches when where_filter changes', async () => {
    const baseRule = makeTableRule(2);
    const seenTableRules: PolicyTableRule[] = [];

    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, async ({ request }) => {
        const body = (await request.json()) as { table_rule: PolicyTableRule };
        seenTableRules.push(body.table_rule);
        return HttpResponse.json(makePreviewResponse(body.table_rule.columns));
      }),
    );

    const { result, rerender } = renderHook(
      ({ whereFilter }: { whereFilter?: string | null }) =>
        useTablePreview({
          policyId: POLICY_CLINICAL,
          snapshotId: null,
          tableRule: { ...baseRule, where_filter: whereFilter },
          rowFilter: '',
        }),
      { initialProps: { whereFilter: "  status = 'active'  " } },
    );

    await waitFor(() => {
      expect(result.current.status).toBe('live');
    });
    expect(seenTableRules).toHaveLength(1);
    expect(seenTableRules[0]?.where_filter).toBe("status = 'active'");

    // Updating where_filter triggers a fresh preview request with the new predicate.
    rerender({ whereFilter: "status = 'pending'" });
    await waitFor(() => {
      expect(seenTableRules).toHaveLength(2);
    });
    expect(seenTableRules[1]?.where_filter).toBe("status = 'pending'");

    // Clearing to whitespace-only omits where_filter from the request payload.
    rerender({ whereFilter: '   ' });
    await waitFor(() => {
      expect(seenTableRules).toHaveLength(3);
    });
    expect(Object.hasOwn(seenTableRules[2] ?? {}, 'where_filter')).toBe(false);
  });
});
