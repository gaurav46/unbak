import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { CatalogTable, DiscoveryJob } from '../api/types';
import * as schemaChangesPanel from '../components/SchemaChangesPanel';
import { CONN_CLINICAL, SNAP_CLINICAL_FULL } from '../mocks/data';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import * as catalogColumnDefs from './catalogColumnDefs';
import * as catalogColumnPanel from './CatalogColumnPanel';
import * as catalogSchemaSidebar from './CatalogSchemaSidebar';

function buildSyntheticEnterpriseCatalog(): { snapshot_id: string; tables: CatalogTable[] } {
  // 500 tables x 40 columns = 20,000 columns total.
  const tables: CatalogTable[] = [];
  for (let t = 0; t < 500; t += 1) {
    const schemaName = `schema_${String(t % 10).padStart(2, '0')}`;
    const tableName = `EnterpriseTable_${String(t).padStart(3, '0')}`;
    const columns: CatalogTable['columns'] = [];
    for (let c = 0; c < 40; c += 1) {
      columns.push({
        id: `00000000-0000-4000-8900-${String(t * 100 + c).padStart(12, '0')}`,
        name: `col_${String(c).padStart(2, '0')}`,
        ordinal: c + 1,
        native_type: c === 39 ? 'hierarchyid' : 'nvarchar(128)',
        logical_type: c === 39 ? 'unsupported' : 'string',
        nullable: c > 0,
        is_primary_key: c === 0,
        classification_label: c % 4 === 0 ? 'phi.direct' : c % 4 === 1 ? 'phi.quasi' : 'public',
        description: c % 5 === 0 ? `Documentation for ${tableName}.col_${c}` : null,
        unsupported_reason: c === 39 ? 'hierarchyid is not decoded yet' : null,
      });
    }
    tables.push({
      id: `00000000-0000-4000-8800-${String(t).padStart(12, '0')}`,
      schema_name: schemaName,
      table_name: tableName,
      estimated_rows: 100000 + t,
      estimated_bytes: 1024 * 1024,
      description: `Synthetic table ${t}`,
      primary_key: ['col_00'],
      foreign_keys: [],
      columns,
    });
  }
  return { snapshot_id: SNAP_CLINICAL_FULL, tables };
}

describe('CatalogExplorerScreen performance benchmark (500 tables, 20,000 columns)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('isolates grid scroll and column filter edits from sidebar re-renders, unsupported count scans, and tableColumns rebuilds', async () => {
    const catalog = buildSyntheticEnterpriseCatalog();
    expect(catalog.tables).toHaveLength(500);
    expect(catalog.tables.reduce((sum, tbl) => sum + tbl.columns.length, 0)).toBe(20000);

    server.use(
      http.get(`${API_BASE}/snapshots/:snapshotId/catalog`, () => HttpResponse.json(catalog)),
    );

    const sidebarRenderSpy = vi.spyOn(catalogSchemaSidebar, 'CatalogSchemaSidebar');
    const unsupportedCountSpy = vi.spyOn(catalogSchemaSidebar, 'computeUnsupportedCountByTableId');
    const buildColumnsSpy = vi.spyOn(catalogColumnDefs, 'buildCatalogTableColumns');

    try {
      renderAppAs('alex.steward', 'catalog');
      await screen.findByRole('heading', { name: 'schema_00.EnterpriseTable_000' });

      const grid = screen.getByTestId('virtualized-column-grid');
      const filterInput = screen.getByLabelText(/filter columns by name, type, or label/i);
      const unsupportedOnlyCheckbox = screen.getByLabelText(/unsupported types only/i);

      // Prove spies observe initial catalog load before clearing for interactive measurements.
      expect(sidebarRenderSpy.mock.calls.length).toBeGreaterThan(0);
      expect(unsupportedCountSpy.mock.calls.length).toBeGreaterThan(0);
      expect(buildColumnsSpy.mock.calls.length).toBeGreaterThan(0);

      // Clear initial load calls before measuring interactive operations.
      sidebarRenderSpy.mockClear();
      unsupportedCountSpy.mockClear();
      buildColumnsSpy.mockClear();

      // 1. 20 scroll events on virtualized-column-grid.
      const tScroll0 = performance.now();
      for (let i = 1; i <= 20; i += 1) {
        grid.scrollTop = i * 52;
        fireEvent.scroll(grid, { target: { scrollTop: i * 52 } });
      }
      const scrollTotalMs = performance.now() - tScroll0;
      const scrollSidebarRenders = sidebarRenderSpy.mock.calls.length;
      const scrollUnsupportedScans = unsupportedCountSpy.mock.calls.length;
      const scrollTableColumnRebuilds = buildColumnsSpy.mock.calls.length;

      // 2. 10 keystrokes in columnFilter input.
      sidebarRenderSpy.mockClear();
      unsupportedCountSpy.mockClear();
      buildColumnsSpy.mockClear();

      const queries = ['c', 'co', 'col', 'col_', 'col_0', 'col_01', 'col_0', 'col_', 'col', ''];
      const tFilter0 = performance.now();
      for (const q of queries) {
        fireEvent.change(filterInput, { target: { value: q } });
      }
      const filterTotalMs = performance.now() - tFilter0;
      const filterSidebarRenders = sidebarRenderSpy.mock.calls.length;
      const filterUnsupportedScans = unsupportedCountSpy.mock.calls.length;
      const filterTableColumnRebuilds = buildColumnsSpy.mock.calls.length;

      // 3. Toggling unsupportedOnly checkbox.
      sidebarRenderSpy.mockClear();
      unsupportedCountSpy.mockClear();
      buildColumnsSpy.mockClear();

      fireEvent.click(unsupportedOnlyCheckbox);
      expect(screen.getByText('Showing 1 of 40 columns')).toBeInTheDocument();
      const toggleSidebarRenders = sidebarRenderSpy.mock.calls.length;
      const toggleUnsupportedScans = unsupportedCountSpy.mock.calls.length;
      const toggleTableColumnRebuilds = buildColumnsSpy.mock.calls.length;

      console.info(
        JSON.stringify({
          benchmark: '500-tables-20000-columns',
          scrollEvents: {
            events: 20,
            totalMs: Number(scrollTotalMs.toFixed(2)),
            msPerEvent: Number((scrollTotalMs / 20).toFixed(2)),
            sidebarRenders: scrollSidebarRenders,
            unsupportedCountScans: scrollUnsupportedScans,
            tableColumnRebuilds: scrollTableColumnRebuilds,
          },
          filterKeystrokes: {
            edits: 10,
            totalMs: Number(filterTotalMs.toFixed(2)),
            msPerEdit: Number((filterTotalMs / 10).toFixed(2)),
            sidebarRenders: filterSidebarRenders,
            unsupportedCountScans: filterUnsupportedScans,
            tableColumnRebuilds: filterTableColumnRebuilds,
          },
          unsupportedToggle: {
            sidebarRenders: toggleSidebarRenders,
            unsupportedCountScans: toggleUnsupportedScans,
            tableColumnRebuilds: toggleTableColumnRebuilds,
          },
        }),
      );

      // Post-fix invariants.
      expect(scrollSidebarRenders).toBe(0);
      expect(scrollUnsupportedScans).toBe(0);
      expect(scrollTableColumnRebuilds).toBe(0);

      expect(filterSidebarRenders).toBe(0);
      expect(filterUnsupportedScans).toBe(0);
      expect(filterTableColumnRebuilds).toBe(0);

      expect(toggleSidebarRenders).toBe(0);
      expect(toggleUnsupportedScans).toBe(0);
      expect(toggleTableColumnRebuilds).toBe(0);

      // 4. DetailPopover still dismisses when columnFilter or unsupportedOnly changes,
      // without rebuilding tableColumns or re-rendering the sidebar.
      const table = screen.getByRole('table', { name: 'schema_00.EnterpriseTable_000' });
      const unsupportedButton = within(table).getByRole('button', { name: /^unsupported$/i });
      fireEvent.click(unsupportedButton);
      expect(
        screen.getByRole('dialog', { name: /unsupported type details for col_39/i }),
      ).toBeInTheDocument();

      sidebarRenderSpy.mockClear();
      buildColumnsSpy.mockClear();
      fireEvent.change(filterInput, { target: { value: 'col_39' } });
      expect(
        screen.queryByRole('dialog', { name: /unsupported type details for col_39/i }),
      ).not.toBeInTheDocument();
      expect(sidebarRenderSpy).toHaveBeenCalledTimes(0);
      expect(buildColumnsSpy).toHaveBeenCalledTimes(0);

      // Open popover again and verify toggling unsupportedOnly also dismisses it.
      fireEvent.click(within(table).getByRole('button', { name: /^unsupported$/i }));
      expect(
        screen.getByRole('dialog', { name: /unsupported type details for col_39/i }),
      ).toBeInTheDocument();

      sidebarRenderSpy.mockClear();
      buildColumnsSpy.mockClear();
      fireEvent.click(unsupportedOnlyCheckbox);
      expect(
        screen.queryByRole('dialog', { name: /unsupported type details for col_39/i }),
      ).not.toBeInTheDocument();
      expect(sidebarRenderSpy).toHaveBeenCalledTimes(0);
      expect(buildColumnsSpy).toHaveBeenCalledTimes(0);
    } finally {
      sidebarRenderSpy.mockRestore();
      unsupportedCountSpy.mockRestore();
      buildColumnsSpy.mockRestore();
    }
  });

  it('isolates 1-second live-clock ticks during an active pending scan and flips timeout state in lockstep', async () => {
    const startMs = Date.parse('2026-12-26T12:00:00.000Z');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(startMs);

    const catalog = buildSyntheticEnterpriseCatalog();
    const pendingJob: DiscoveryJob = {
      id: '00000000-0000-4000-8019-000000000901',
      connection_id: CONN_CLINICAL,
      status: 'pending',
      trigger_source: 'manual',
      requested_by: '00000000-0000-4000-8001-000000000002',
      lease_owner: null,
      lease_expires_at: null,
      snapshot_id: null,
      tables_discovered: 0,
      suggestions_registered: 0,
      error_detail: null,
      created_at: new Date(startMs).toISOString(),
      started_at: null,
      finished_at: null,
    };

    server.use(
      http.get(`${API_BASE}/snapshots/:snapshotId/catalog`, () => HttpResponse.json(catalog)),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json([pendingJob]),
      ),
    );

    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const sidebarRenderSpy = vi.spyOn(catalogSchemaSidebar, 'CatalogSchemaSidebar');
    const columnPanelRenderSpy = vi.spyOn(catalogColumnPanel, 'CatalogColumnPanel');
    const changesPanelRenderSpy = vi.spyOn(schemaChangesPanel, 'SchemaChangesPanel');

    try {
      renderAppAs('riley.operator', 'catalog');
      await screen.findByRole('heading', { name: 'schema_00.EnterpriseTable_000' });
      const statusStrip = await screen.findByTestId('catalog-discovery-status-strip');
      expect(within(statusStrip).getByRole('status')).toHaveTextContent(
        /discovery scan queued — waiting for an active unbak-worker/i,
      );
      const refreshingBtn = screen.getByRole('button', { name: /refreshing…/i });
      expect(refreshingBtn).not.toBeDisabled();
      expect(refreshingBtn).toHaveAttribute('aria-disabled', 'true');

      // Both leaf subscribers must share a single 1,000 ms interval.
      const oneSecondIntervals = setIntervalSpy.mock.calls.filter(([, delay]) => delay === 1_000);
      expect(oneSecondIntervals).toHaveLength(1);

      // Confirm spies observed initial mount before clearing for tick measurement.
      expect(sidebarRenderSpy.mock.calls.length).toBeGreaterThan(0);
      expect(columnPanelRenderSpy.mock.calls.length).toBeGreaterThan(0);

      sidebarRenderSpy.mockClear();
      columnPanelRenderSpy.mockClear();
      changesPanelRenderSpy.mockClear();

      let tickTotalMs = 0;
      for (let tick = 1; tick <= 20; tick += 1) {
        const tickStart = performance.now();
        act(() => {
          vi.advanceTimersByTime(1_000);
        });
        tickTotalMs += performance.now() - tickStart;

        if (tick === 14) {
          expect(within(statusStrip).getByRole('status')).toHaveTextContent(
            /discovery scan queued — waiting for an active unbak-worker/i,
          );
          expect(within(statusStrip).getByText('14s ago')).toBeInTheDocument();
          const tickRefreshingBtn = screen.getByRole('button', { name: /refreshing…/i });
          expect(tickRefreshingBtn).not.toBeDisabled();
          expect(tickRefreshingBtn).toHaveAttribute('aria-disabled', 'true');
        } else if (tick === 15) {
          // Both the status strip and refresh button must transition on the exact same tick.
          expect(within(statusStrip).getByRole('status')).toHaveTextContent(
            /no active unbak-worker has picked up this scan yet/i,
          );
          expect(within(statusStrip).getByText('Queued 15s ago')).toBeInTheDocument();
          const queuedBtn = screen.getByRole('button', { name: /queued \(no worker\)/i });
          expect(queuedBtn).toHaveAttribute('aria-disabled', 'true');
        }
      }

      const sidebarRenders = sidebarRenderSpy.mock.calls.length;
      const columnPanelRenders = columnPanelRenderSpy.mock.calls.length;
      const changesPanelRenders = changesPanelRenderSpy.mock.calls.length;

      console.info(
        JSON.stringify({
          benchmark: '500-tables-20000-columns-active-pending-clock-ticks',
          ticks: 20,
          totalMs: Number(tickTotalMs.toFixed(2)),
          msPerTick: Number((tickTotalMs / 20).toFixed(2)),
          sidebarRenders,
          columnPanelRenders,
          changesPanelRenders,
          oneSecondIntervals: oneSecondIntervals.length,
        }),
      );

      expect(within(statusStrip).getByText('Queued 20s ago')).toBeInTheDocument();
      expect(sidebarRenders).toBe(0);
      expect(columnPanelRenders).toBe(0);
      expect(changesPanelRenders).toBe(0);
    } finally {
      setIntervalSpy.mockRestore();
      sidebarRenderSpy.mockRestore();
      columnPanelRenderSpy.mockRestore();
      changesPanelRenderSpy.mockRestore();
    }
  });

  it('isolates 1-second live-clock ticks during an active leased scan across Catalog Tree and Schema Changes tabs', async () => {
    const startMs = Date.parse('2026-12-26T12:05:00.000Z');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(startMs);

    const catalog = buildSyntheticEnterpriseCatalog();
    const leasedJob: DiscoveryJob = {
      id: '00000000-0000-4000-8019-000000000902',
      connection_id: CONN_CLINICAL,
      status: 'leased',
      trigger_source: 'manual',
      requested_by: '00000000-0000-4000-8001-000000000002',
      lease_owner: 'worker-perf-01',
      lease_expires_at: new Date(startMs + 60_000).toISOString(),
      snapshot_id: null,
      tables_discovered: 0,
      suggestions_registered: 0,
      error_detail: null,
      created_at: new Date(startMs).toISOString(),
      started_at: new Date(startMs).toISOString(),
      finished_at: null,
    };

    server.use(
      http.get(`${API_BASE}/snapshots/:snapshotId/catalog`, () => HttpResponse.json(catalog)),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json([leasedJob]),
      ),
    );

    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const sidebarRenderSpy = vi.spyOn(catalogSchemaSidebar, 'CatalogSchemaSidebar');
    const columnPanelRenderSpy = vi.spyOn(catalogColumnPanel, 'CatalogColumnPanel');
    const changesPanelRenderSpy = vi.spyOn(schemaChangesPanel, 'SchemaChangesPanel');

    try {
      renderAppAs('riley.operator', 'catalog');
      await screen.findByRole('heading', { name: 'schema_00.EnterpriseTable_000' });
      const statusStrip = await screen.findByTestId('catalog-discovery-status-strip');
      expect(within(statusStrip).getByRole('status')).toHaveTextContent(
        /scanning source via worker-perf-01/i,
      );

      const oneSecondIntervals = setIntervalSpy.mock.calls.filter(([, delay]) => delay === 1_000);
      expect(oneSecondIntervals).toHaveLength(1);

      expect(sidebarRenderSpy.mock.calls.length).toBeGreaterThan(0);
      expect(columnPanelRenderSpy.mock.calls.length).toBeGreaterThan(0);

      sidebarRenderSpy.mockClear();
      columnPanelRenderSpy.mockClear();
      changesPanelRenderSpy.mockClear();

      const tTree0 = performance.now();
      for (let tick = 1; tick <= 20; tick += 1) {
        act(() => {
          vi.advanceTimersByTime(1_000);
        });
      }
      const treeTickTotalMs = performance.now() - tTree0;

      const treeSidebarRenders = sidebarRenderSpy.mock.calls.length;
      const treeColumnPanelRenders = columnPanelRenderSpy.mock.calls.length;
      const treeChangesPanelRenders = changesPanelRenderSpy.mock.calls.length;

      expect(within(statusStrip).getByText('20s ago')).toBeInTheDocument();

      // Switch to Schema Changes tab and verify 20 more 1-second ticks produce 0 SchemaChangesPanel renders.
      fireEvent.click(screen.getByRole('tab', { name: /schema changes/i }));
      await waitFor(() => {
        expect(changesPanelRenderSpy.mock.calls.length).toBeGreaterThan(0);
      });

      sidebarRenderSpy.mockClear();
      columnPanelRenderSpy.mockClear();
      changesPanelRenderSpy.mockClear();

      const tChanges0 = performance.now();
      for (let tick = 1; tick <= 20; tick += 1) {
        act(() => {
          vi.advanceTimersByTime(1_000);
        });
      }
      const changesTickTotalMs = performance.now() - tChanges0;

      const changesTabSidebarRenders = sidebarRenderSpy.mock.calls.length;
      const changesTabColumnPanelRenders = columnPanelRenderSpy.mock.calls.length;
      const changesTabChangesPanelRenders = changesPanelRenderSpy.mock.calls.length;

      console.info(
        JSON.stringify({
          benchmark: '500-tables-20000-columns-active-leased-clock-ticks',
          treeTab: {
            ticks: 20,
            totalMs: Number(treeTickTotalMs.toFixed(2)),
            msPerTick: Number((treeTickTotalMs / 20).toFixed(2)),
            sidebarRenders: treeSidebarRenders,
            columnPanelRenders: treeColumnPanelRenders,
            changesPanelRenders: treeChangesPanelRenders,
          },
          changesTab: {
            ticks: 20,
            totalMs: Number(changesTickTotalMs.toFixed(2)),
            msPerTick: Number((changesTickTotalMs / 20).toFixed(2)),
            sidebarRenders: changesTabSidebarRenders,
            columnPanelRenders: changesTabColumnPanelRenders,
            changesPanelRenders: changesTabChangesPanelRenders,
          },
        }),
      );

      expect(within(statusStrip).getByText('40s ago')).toBeInTheDocument();
      expect(treeSidebarRenders).toBe(0);
      expect(treeColumnPanelRenders).toBe(0);
      expect(treeChangesPanelRenders).toBe(0);
      expect(changesTabSidebarRenders).toBe(0);
      expect(changesTabColumnPanelRenders).toBe(0);
      expect(changesTabChangesPanelRenders).toBe(0);
    } finally {
      setIntervalSpy.mockRestore();
      sidebarRenderSpy.mockRestore();
      columnPanelRenderSpy.mockRestore();
      changesPanelRenderSpy.mockRestore();
    }
  });
});
