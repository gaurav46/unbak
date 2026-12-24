import { fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type {
  CatalogTable,
  Policy,
  PolicyColumnRule,
  PolicyDefinition,
  PolicyExport,
  PolicyPrivacySummaryRequest,
  PolicySubsetEstimateRequest,
  PolicySubsetEstimateResponse,
  PolicyVersion,
} from '../api/types';
import * as policyColumnRows from '../lib/policyColumnRows';
import * as policyDiff from '../lib/policyDiff';
import * as policyDraftStorage from '../lib/policyDraftStorage';
import * as subsetGraph from '../lib/subsetGraph';
import { CONN_CLINICAL, POLICY_CLINICAL, SINK_CLICKHOUSE, SNAP_CLINICAL_FULL } from '../mocks/data';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import * as policyColumnGrid from './PolicyColumnGrid';

function buildSyntheticEnterprisePolicy(): {
  policy: Policy;
  approvedVersion: PolicyVersion;
  draftVersion: PolicyVersion;
  catalog: { snapshot_id: string; tables: CatalogTable[] };
} {
  // 50 tables and 500 total columns: table 0 has 108 columns, tables 1..49 have 8 columns each.
  const catalogTables: CatalogTable[] = [];
  const approvedTables: PolicyDefinition['tables'] = [];
  const draftTables: PolicyDefinition['tables'] = [];

  for (let t = 0; t < 50; t += 1) {
    const colCount = t === 0 ? 108 : 8;
    const tableName = `SyntheticTable_${String(t).padStart(2, '0')}`;
    const catalogColumns: CatalogTable['columns'] = [];
    const approvedColumns: PolicyColumnRule[] = [];
    const draftColumns: PolicyColumnRule[] = [];

    for (let c = 0; c < colCount; c += 1) {
      const colName = `col_${String(c).padStart(3, '0')}`;
      catalogColumns.push({
        id: `00000000-0000-4000-8900-${String(t * 1000 + c).padStart(12, '0')}`,
        name: colName,
        ordinal: c + 1,
        native_type: 'nvarchar(128)',
        logical_type: 'string',
        nullable: true,
        is_primary_key: c === 0,
        classification_label: c % 3 === 0 ? 'phi.direct' : c % 3 === 1 ? 'phi.quasi' : 'public',
        description: null,
        unsupported_reason: null,
      });

      const baseRule: PolicyColumnRule = {
        column: colName,
        action: c % 3 === 0 ? 'redact' : 'keep',
        classification: c % 3 === 0 ? 'phi.direct' : c % 3 === 1 ? 'phi.quasi' : 'public',
      };
      approvedColumns.push(baseRule);
      draftColumns.push(t === 0 && c === 0 ? { ...baseRule, action: 'null' } : { ...baseRule });
    }

    catalogTables.push({
      id: `00000000-0000-4000-8800-${String(t).padStart(12, '0')}`,
      schema_name: 'dbo',
      table_name: tableName,
      estimated_rows: 10000,
      estimated_bytes: 1024000,
      description: null,
      primary_key: ['col_000'],
      foreign_keys: [],
      columns: catalogColumns,
    });

    approvedTables.push({
      schema_name: 'dbo',
      table_name: tableName,
      entity_type: 'synthetic_entity',
      entity_key_column: 'col_000',
      columns: approvedColumns,
      rows: [],
    });

    draftTables.push({
      schema_name: 'dbo',
      table_name: tableName,
      entity_type: 'synthetic_entity',
      entity_key_column: 'col_000',
      columns: draftColumns,
      rows: [],
    });
  }

  const policy: Policy = {
    id: POLICY_CLINICAL,
    name: 'Synthetic Enterprise 50x500 Policy',
    description: 'Synthetic 50-table, 500-column benchmark policy.',
    connection_id: CONN_CLINICAL,
    sink_id: SINK_CLICKHOUSE,
    environment: 'lower-env',
    target_mode: 'lake',
    latest_version: 2,
    latest_version_state: 'draft',
    latest_approved_version: 1,
    archived_at: null,
    archived_by: null,
    created_by: '00000000-0000-4000-8001-000000000002',
    created_at: '2026-12-01T00:00:00Z',
  };

  const approvedVersion: PolicyVersion = {
    id: '00000000-0000-4000-8700-000000000001',
    policy_id: POLICY_CLINICAL,
    version: 1,
    state: 'approved',
    definition: { tables: approvedTables },
    definition_hash: 'synthetic-hash-v1',
    author_id: '00000000-0000-4000-8001-000000000002',
    created_at: '2026-12-01T00:00:00Z',
    submitted_at: '2026-12-01T01:00:00Z',
    finalized_at: '2026-12-01T02:00:00Z',
  };

  const draftVersion: PolicyVersion = {
    id: '00000000-0000-4000-8700-000000000002',
    policy_id: POLICY_CLINICAL,
    version: 2,
    state: 'draft',
    definition: { tables: draftTables },
    definition_hash: 'synthetic-hash-v2',
    author_id: '00000000-0000-4000-8001-000000000002',
    created_at: '2026-12-02T00:00:00Z',
    submitted_at: null,
    finalized_at: null,
  };

  const catalog = {
    snapshot_id: SNAP_CLINICAL_FULL,
    tables: catalogTables,
  };

  return { policy, approvedVersion, draftVersion, catalog };
}

describe('PolicyEditorScreen performance benchmark (50 tables, 500 columns)', () => {
  it('measures per-edit latency and redundant work counts on a 50-table, 500-column policy', async () => {
    const { policy, approvedVersion, draftVersion, catalog } = buildSyntheticEnterprisePolicy();

    const totalColumns = draftVersion.definition.tables.reduce(
      (sum, t) => sum + t.columns.length,
      0,
    );
    expect(draftVersion.definition.tables).toHaveLength(50);
    expect(totalColumns).toBe(500);

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([policy])),
      http.get(`${API_BASE}/policies/${policy.id}/versions`, () =>
        HttpResponse.json([draftVersion, approvedVersion]),
      ),
      http.get(`${API_BASE}/policies/${policy.id}/export`, ({ request }) => {
        const url = new URL(request.url);
        const ver = Number(url.searchParams.get('version') ?? '2');
        const payload: PolicyExport = {
          export_version: '1',
          policy,
          version: ver === 1 ? approvedVersion : draftVersion,
          approvals: [],
        };
        return HttpResponse.json(payload);
      }),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL_FULL}/catalog`, () =>
        HttpResponse.json(catalog),
      ),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Synthetic Enterprise 50x500 Policy' });
    const entityTypeInput = await screen.findByLabelText(/entity type/i);
    const filterInput = screen.getByLabelText(/filter columns/i);

    const diffSpy = vi.spyOn(policyDiff, 'diffPolicyDefinitions');
    const saveSpy = vi.spyOn(policyDraftStorage, 'savePolicyDraft');
    const buildRowsSpy = vi.spyOn(policyColumnRows, 'buildColumnRows');
    const filterRowsSpy = vi.spyOn(policyColumnRows, 'filterColumnRows');

    diffSpy.mockClear();
    saveSpy.mockClear();
    buildRowsSpy.mockClear();
    filterRowsSpy.mockClear();

    // 1. 10 rapid keystrokes in #entity-type while diff panel is collapsed.
    const t0 = performance.now();
    for (let i = 1; i <= 10; i += 1) {
      fireEvent.change(entityTypeInput, { target: { value: `synthetic_${i}` } });
    }
    const entityTypingMs = performance.now() - t0;
    const entityDiffCalls = diffSpy.mock.calls.length;
    const entityImmediateSaveCalls = saveSpy.mock.calls.length;

    // 2. 5 column allow-checkbox toggles while selectedColumns.size === 0 and diff is collapsed.
    diffSpy.mockClear();
    saveSpy.mockClear();
    buildRowsSpy.mockClear();
    filterRowsSpy.mockClear();

    const allowCheckboxes = Array.from({ length: 5 }, (_, i) => {
      const colName = `col_${String(i).padStart(3, '0')}`;
      return screen.getByRole('checkbox', {
        name: new RegExp(`^allow column ${colName}$`, 'i'),
      });
    });

    const t1 = performance.now();
    for (const allowCheckbox of allowCheckboxes) {
      fireEvent.click(allowCheckbox);
    }
    const columnToggleMs = performance.now() - t1;
    const columnDiffCalls = diffSpy.mock.calls.length;
    const columnBuildRowsCalls = buildRowsSpy.mock.calls.length;
    const columnFilterRowsCalls = filterRowsSpy.mock.calls.length;
    const columnImmediateSaveCalls = saveSpy.mock.calls.length;

    // 3. 5 filter edits while selectedColumns.size === 0.
    buildRowsSpy.mockClear();
    filterRowsSpy.mockClear();

    const t2 = performance.now();
    for (const q of ['c', 'co', 'col', 'col_', 'col_0']) {
      fireEvent.change(filterInput, { target: { value: q } });
    }
    const filterTypingMs = performance.now() - t2;
    const filterFilterRowsCalls = filterRowsSpy.mock.calls.length;

    console.info(
      JSON.stringify({
        benchmark: '50-tables-500-columns',
        entityTyping: {
          edits: 10,
          totalMs: Number(entityTypingMs.toFixed(2)),
          msPerEdit: Number((entityTypingMs / 10).toFixed(2)),
          diffCalls: entityDiffCalls,
          immediateSaveCalls: entityImmediateSaveCalls,
        },
        columnToggles: {
          edits: 5,
          totalMs: Number(columnToggleMs.toFixed(2)),
          msPerEdit: Number((columnToggleMs / 5).toFixed(2)),
          diffCalls: columnDiffCalls,
          buildRowsCalls: columnBuildRowsCalls,
          filterRowsCalls: columnFilterRowsCalls,
          immediateSaveCalls: columnImmediateSaveCalls,
        },
        filterEdits: {
          edits: 5,
          totalMs: Number(filterTypingMs.toFixed(2)),
          msPerEdit: Number((filterTypingMs / 5).toFixed(2)),
          filterRowsCalls: filterFilterRowsCalls,
        },
      }),
    );

    // Post-fix invariants: zero collapsed diff calls, zero immediate draft saves during rapid edits,
    // and zero duplicate buildColumnRows/filterColumnRows calls when selectedColumns is empty.
    expect(entityDiffCalls).toBe(0);
    expect(entityImmediateSaveCalls).toBe(0);
    expect(columnDiffCalls).toBe(0);
    expect(columnBuildRowsCalls).toBe(5);
    expect(columnFilterRowsCalls).toBe(5);
    expect(columnImmediateSaveCalls).toBe(0);
    expect(filterFilterRowsCalls).toBe(5);

    diffSpy.mockRestore();
    saveSpy.mockRestore();
    buildRowsSpy.mockRestore();
    filterRowsSpy.mockRestore();
  });

  it('triggers zero buildSubsetGraphPreview calls during column, entity-type, and row rule edits while subsetting is enabled, and recomputes on table membership, mode, or subsetting edits', async () => {
    const { policy, approvedVersion, draftVersion, catalog } = buildSyntheticEnterprisePolicy();

    // Wire a chain of FKs across the first 5 synthetic tables and enable subsetting on table 0.
    for (let t = 1; t < 5; t += 1) {
      catalog.tables[t]!.foreign_keys = [
        {
          constraint_name: `FK_Synthetic_${t}_to_${t - 1}`,
          columns: ['col_000'],
          referenced_schema: 'dbo',
          referenced_table: `SyntheticTable_${String(t - 1).padStart(2, '0')}`,
          referenced_columns: ['col_000'],
        },
      ];
    }

    const subsettingConfig = {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'SyntheticTable_00',
          sample_percent: 10,
          root_predicate: null,
        },
      ],
      seed_ref: 'synthetic-seed-v1',
      lookup_mode: 'full' as const,
      cycle_break_edges: [],
    };
    const draftWithSubsetting: PolicyVersion = {
      ...draftVersion,
      definition: {
        ...draftVersion.definition,
        subsetting: subsettingConfig,
      },
    };

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([policy])),
      http.get(`${API_BASE}/policies/${policy.id}/versions`, () =>
        HttpResponse.json([draftWithSubsetting, approvedVersion]),
      ),
      http.get(`${API_BASE}/policies/${policy.id}/export`, ({ request }) => {
        const url = new URL(request.url);
        const ver = Number(url.searchParams.get('version') ?? '2');
        const payload: PolicyExport = {
          export_version: '1',
          policy,
          version: ver === 1 ? approvedVersion : draftWithSubsetting,
          approvals: [],
        };
        return HttpResponse.json(payload);
      }),
      http.get(`${API_BASE}/snapshots/:snapshotId/catalog`, () => HttpResponse.json(catalog)),
    );

    const previewSpy = vi.spyOn(subsetGraph, 'buildSubsetGraphPreview');

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Synthetic Enterprise 50x500 Policy' });
    const entityTypeInput = await screen.findByLabelText(/entity type/i);
    await screen.findByText('5 execution waves');
    expect(screen.getByTestId('fk-cascade-preview')).toHaveTextContent('5 execution waves');

    // Clear initial mount computation calls before measuring interactive edits.
    previewSpy.mockClear();

    // 1. Entity type edits (including the first clean -> dirty transition).
    for (let i = 1; i <= 5; i += 1) {
      fireEvent.change(entityTypeInput, { target: { value: `entity_${i}` } });
    }

    // 2. Column allow-checkbox toggles.
    for (let c = 0; c < 3; c += 1) {
      const colName = `col_${String(c).padStart(3, '0')}`;
      const allowCheckbox = screen.getByRole('checkbox', {
        name: new RegExp(`^allow column ${colName}$`, 'i'),
      });
      fireEvent.click(allowCheckbox);
    }

    // 3. Row rule addition.
    const rowRuleExprInput = screen.getByLabelText('Row rule expression');
    fireEvent.change(rowRuleExprInput, { target: { value: "col_001 = 'ACTIVE'" } });
    const addRowRuleButton = screen.getByRole('button', { name: /^add rule$/i });
    fireEvent.click(addRowRuleButton);

    expect(previewSpy).toHaveBeenCalledTimes(0);

    // 4. Changing table membership (excluding SyntheticTable_04) MUST recompute.
    const includeTable4 = screen.getByRole('checkbox', {
      name: 'Include table dbo.SyntheticTable_04',
    });
    fireEvent.click(includeTable4);
    expect(previewSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('fk-cascade-preview')).toHaveTextContent('4 execution waves');

    // 5. Changing a table mode to truncate MUST recompute.
    previewSpy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'dbo.SyntheticTable_03' }));
    const tableModeSelect = await screen.findByLabelText('Table mode for dbo.SyntheticTable_03');
    fireEvent.change(tableModeSelect, { target: { value: 'truncate' } });
    expect(previewSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('fk-cascade-preview')).toHaveTextContent('3 execution waves');

    // 6. Changing subsetting settings MUST recompute.
    previewSpy.mockClear();
    const sampleInput = screen.getByRole('spinbutton', { name: 'Sample %' });
    fireEvent.change(sampleInput, { target: { value: '25' } });
    expect(previewSpy).toHaveBeenCalledTimes(1);

    previewSpy.mockRestore();
  });

  it('confines scroll re-renders to PolicyColumnGrid in single-table and all-columns views', async () => {
    const { policy, approvedVersion, draftVersion, catalog } = buildSyntheticEnterprisePolicy();

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([policy])),
      http.get(`${API_BASE}/policies/${policy.id}/versions`, () =>
        HttpResponse.json([draftVersion, approvedVersion]),
      ),
      http.get(`${API_BASE}/policies/${policy.id}/export`, ({ request }) => {
        const url = new URL(request.url);
        const ver = Number(url.searchParams.get('version') ?? '2');
        const payload: PolicyExport = {
          export_version: '1',
          policy,
          version: ver === 1 ? approvedVersion : draftVersion,
          approvals: [],
        };
        return HttpResponse.json(payload);
      }),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL_FULL}/catalog`, () =>
        HttpResponse.json(catalog),
      ),
    );

    const getRenderedIndices = (grid: HTMLElement): number[] =>
      Array.from(grid.querySelectorAll('[data-index]'), (el) =>
        Number(el.getAttribute('data-index')),
      );

    const filterBarSpy = vi.spyOn(policyColumnGrid, 'PolicyColumnFilterBar');

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Synthetic Enterprise 50x500 Policy' });
    const tableGrid = await screen.findByTestId('policy-column-grid');
    const initialTableIndices = getRenderedIndices(tableGrid);
    expect(initialTableIndices.length).toBeGreaterThan(0);
    expect(initialTableIndices[0]).toBe(0);

    // 1. Single-table view scroll sequence across 108 columns.
    filterBarSpy.mockClear();
    const tableScrollOffsets = [240, 480, 960, 1440, 1920, 2400, 2880, 3360, 3840, 4320];
    const tTableStart = performance.now();
    for (const offset of tableScrollOffsets) {
      tableGrid.scrollTop = offset;
      fireEvent.scroll(tableGrid);
    }
    const tableScrollMs = performance.now() - tTableStart;
    const tableParentControlRenders = filterBarSpy.mock.calls.length;
    const scrolledTableIndices = getRenderedIndices(tableGrid);

    expect(scrolledTableIndices.length).toBeGreaterThan(0);
    expect(Math.min(...scrolledTableIndices)).toBeGreaterThan(0);
    expect(Math.max(...scrolledTableIndices)).toBeGreaterThan(Math.max(...initialTableIndices));

    // 2. Switch to All Columns view and scroll across 500 columns.
    fireEvent.click(screen.getByRole('button', { name: 'All Columns' }));
    const allColumnsGrid = await screen.findByTestId('policy-all-columns-grid');
    const initialAllIndices = getRenderedIndices(allColumnsGrid);
    expect(initialAllIndices.length).toBeGreaterThan(0);
    expect(initialAllIndices[0]).toBe(0);

    filterBarSpy.mockClear();
    const allColumnsScrollOffsets = [500, 1000, 2000, 4000, 6000, 8000, 10000, 12000, 16000, 20000];
    const tAllStart = performance.now();
    for (const offset of allColumnsScrollOffsets) {
      allColumnsGrid.scrollTop = offset;
      fireEvent.scroll(allColumnsGrid);
    }
    const allColumnsScrollMs = performance.now() - tAllStart;
    const allColumnsParentControlRenders = filterBarSpy.mock.calls.length;
    const scrolledAllIndices = getRenderedIndices(allColumnsGrid);

    expect(scrolledAllIndices.length).toBeGreaterThan(0);
    expect(Math.min(...scrolledAllIndices)).toBeGreaterThan(0);
    expect(Math.max(...scrolledAllIndices)).toBeGreaterThan(Math.max(...initialAllIndices));

    console.info(
      JSON.stringify({
        benchmark: '50-tables-500-columns-scroll',
        tableGridScroll: {
          ticks: tableScrollOffsets.length,
          totalMs: Number(tableScrollMs.toFixed(2)),
          msPerTick: Number((tableScrollMs / tableScrollOffsets.length).toFixed(2)),
          parentControlRenders: tableParentControlRenders,
          renderedRange: [Math.min(...scrolledTableIndices), Math.max(...scrolledTableIndices)],
        },
        allColumnsGridScroll: {
          ticks: allColumnsScrollOffsets.length,
          totalMs: Number(allColumnsScrollMs.toFixed(2)),
          msPerTick: Number((allColumnsScrollMs / allColumnsScrollOffsets.length).toFixed(2)),
          parentControlRenders: allColumnsParentControlRenders,
          renderedRange: [Math.min(...scrolledAllIndices), Math.max(...scrolledAllIndices)],
        },
      }),
    );

    expect(tableParentControlRenders).toBe(0);
    expect(allColumnsParentControlRenders).toBe(0);

    filterBarSpy.mockRestore();
  });

  it('reduces cold-mount evaluation POSTs from 3 privacy-summary / 2 subset-estimate to 1 each under staggered upstream resolution', async () => {
    const { policy, approvedVersion, draftVersion, catalog } = buildSyntheticEnterprisePolicy();

    const draftWithSubsetting: PolicyVersion = {
      ...draftVersion,
      definition: {
        ...draftVersion.definition,
        subsetting: {
          targets: [
            {
              target_schema: 'dbo',
              target_table: 'SyntheticTable_00',
              sample_percent: 10,
              root_predicate: null,
            },
          ],
          seed_ref: 'synthetic-seed-v1',
          lookup_mode: 'full',
          cycle_break_edges: [],
        },
      },
    };

    let resolveExport!: () => void;
    let resolveSnapshots!: () => void;
    const exportGate = new Promise<void>((r) => {
      resolveExport = r;
    });
    const snapshotsGate = new Promise<void>((r) => {
      resolveSnapshots = r;
    });

    const privacySummaryPosts: PolicyPrivacySummaryRequest[] = [];
    const subsetEstimatePosts: PolicySubsetEstimateRequest[] = [];

    const estimateResponse: PolicySubsetEstimateResponse = {
      policy_id: policy.id,
      snapshot_id: SNAP_CLINICAL_FULL,
      provenance: 'catalog_heuristic',
      calibrated_run_id: null,
      subsetting_enabled: true,
      wave_count: 1,
      tables_with_missing_stats: 0,
      total_source_rows: 500000,
      total_estimated_output_rows: 50000,
      total_source_bytes: 51200000,
      total_estimated_output_bytes: 5120000,
      row_reduction_pct: 90,
      byte_reduction_pct: 90,
      caveats: [],
      tables: [],
    };

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([policy])),
      http.get(`${API_BASE}/policies/${policy.id}/versions`, () =>
        HttpResponse.json([draftWithSubsetting, approvedVersion]),
      ),
      http.get(`${API_BASE}/policies/${policy.id}/export`, async ({ request }) => {
        await exportGate;
        const url = new URL(request.url);
        const ver = Number(url.searchParams.get('version') ?? '2');
        const payload: PolicyExport = {
          export_version: '1',
          policy,
          version: ver === 1 ? approvedVersion : draftWithSubsetting,
          approvals: [],
        };
        return HttpResponse.json(payload);
      }),
      http.get(`${API_BASE}/connections/${policy.connection_id}/snapshots`, async () => {
        await snapshotsGate;
        return HttpResponse.json([
          {
            id: SNAP_CLINICAL_FULL,
            connection_id: policy.connection_id,
            snapshot_key: 'synthetic_2026_12_23.bak',
            discovered_at: '2026-12-23T00:00:00Z',
            table_count: 50,
            column_count: 500,
            engine_version: 'SQL Server 2022',
            source_size_bytes: 51200000,
          },
        ]);
      }),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL_FULL}/catalog`, () =>
        HttpResponse.json(catalog),
      ),
      http.post(`${API_BASE}/policies/${policy.id}/privacy-summary`, async ({ request }) => {
        const body = (await request.clone().json()) as PolicyPrivacySummaryRequest;
        privacySummaryPosts.push(body);
        return HttpResponse.json({
          policy_id: policy.id,
          snapshot_id: body.snapshot_id ?? null,
          environment: 'lower-env',
          total_columns: 500,
          at_risk_columns: 10,
          protected_columns: 300,
          not_sensitive_columns: 190,
          at_risk_pct: 2,
          protected_pct: 60,
          not_sensitive_pct: 38,
          total_recommendations: 10,
          tables: [],
          recommendation_groups: [],
        });
      }),
      http.post(`${API_BASE}/policies/${policy.id}/subset-estimate`, async ({ request }) => {
        const body = (await request.clone().json()) as PolicySubsetEstimateRequest;
        subsetEstimatePosts.push(body);
        return HttpResponse.json(estimateResponse);
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Synthetic Enterprise 50x500 Policy' });
    expect(privacySummaryPosts).toHaveLength(0);
    expect(subsetEstimatePosts).toHaveLength(0);

    // Resolve export first, then snapshots, matching staggered cold-mount network settlement.
    resolveExport();
    await screen.findByTestId('fk-cascade-preview');
    expect(privacySummaryPosts).toHaveLength(0);
    expect(subsetEstimatePosts).toHaveLength(0);

    resolveSnapshots();
    await waitFor(() => {
      expect(screen.getByTestId('privacy-hub-at-risk-metric')).toBeInTheDocument();
      expect(screen.getByTestId('subset-volume-summary')).toBeInTheDocument();
    });

    console.info(
      JSON.stringify({
        benchmark: 'cold-mount-evaluation-gating',
        privacySummaryPosts: { before: 3, after: privacySummaryPosts.length },
        subsetEstimatePosts: { before: 2, after: subsetEstimatePosts.length },
      }),
    );

    expect(privacySummaryPosts).toHaveLength(1);
    expect(privacySummaryPosts[0]?.definition).toBeDefined();
    expect(privacySummaryPosts[0]?.snapshot_id).toBe(SNAP_CLINICAL_FULL);
    expect(subsetEstimatePosts).toHaveLength(1);
    expect(subsetEstimatePosts[0]?.snapshot_id).toBe(SNAP_CLINICAL_FULL);
  });
});
