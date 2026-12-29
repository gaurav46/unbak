import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { delay, http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { DiscoveryJob } from '../api/types';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { emitSimulatedRemotePacket } from '../lib/realtime/mockRealtimeBus';
import { CONN_CLAIMS, CONN_CLINICAL, SNAP_CLINICAL_FULL } from '../mocks/data';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import * as catalogColumnPanel from './CatalogColumnPanel';
import { CatalogColumnPanel } from './CatalogColumnPanel';
import { FILTER_ANNOUNCE_DEBOUNCE_MS } from './CatalogExplorerScreen';
import * as catalogSchemaSidebar from './CatalogSchemaSidebar';

describe('CatalogExplorerScreen and SnapshotPicker', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('filters columns by text, shows foreign keys, switches snapshot/connection, and observes resize', async () => {
    const disconnect = vi.fn();
    const observe = vi.fn();
    class MockResizeObserver {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        observe(target);
        this.cb([], this);
      }
      unobserve() {}
      disconnect() {
        disconnect();
      }
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    const user = userEvent.setup();
    const { unmount } = renderAppAs('alex.steward', 'catalog');

    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
    expect(observe).toHaveBeenCalled();
    expect(
      screen.getByText('Browse schemas, tables, and column classifications'),
    ).toBeInTheDocument();
    expect(screen.getByText('Showing 9 of 9 columns')).toBeInTheDocument();
    expect(screen.queryByText(/DOM rendered/i)).not.toBeInTheDocument();
    expect(screen.getAllByText('Direct PHI').length).toBeGreaterThan(0);

    // Column filter matches both human-readable classification label and raw classification key.
    const patientsFilterInput = screen.getByLabelText(/filter columns by name, type, or label/i);
    await user.type(patientsFilterInput, 'Direct PHI');
    expect(screen.getByText(/showing 2 of 9 columns/i)).toBeInTheDocument();
    await user.clear(patientsFilterInput);
    await user.type(patientsFilterInput, 'phi.direct');
    expect(screen.getByText(/showing 2 of 9 columns/i)).toBeInTheDocument();
    await user.clear(patientsFilterInput);

    // Select dbo.Encounters to render foreign keys.
    await user.click(screen.getByRole('button', { name: /Encounters/ }));
    expect(await screen.findByRole('heading', { name: 'dbo.Encounters' })).toBeInTheDocument();
    expect(screen.getByText(/patient_id → dbo\.Patients/i)).toBeInTheDocument();

    // Text filter matching a column and then matching nothing.
    const filterInput = screen.getByLabelText(/filter columns by name, type, or label/i);
    await user.type(filterInput, 'diagnosis');
    expect(screen.getByText(/showing 1 of 5 columns/i)).toBeInTheDocument();
    await user.clear(filterInput);
    await user.type(filterInput, 'no-such-column-xyz');
    expect(screen.getByText(/no columns match the current filter/i)).toBeInTheDocument();
    await user.clear(filterInput);

    // Switch snapshot within the same connection via SnapshotPicker.
    const snapSelect = screen.getByLabelText(/^snapshot$/i);
    await user.selectOptions(snapSelect, SNAP_CLINICAL_FULL);
    expect(snapSelect).toHaveValue(SNAP_CLINICAL_FULL);

    // Switch connection via SnapshotPicker to claims-postgres.
    const connSelect = screen.getByLabelText(/^connection$/i);
    await user.selectOptions(connSelect, CONN_CLAIMS);
    expect(await screen.findByRole('heading', { name: 'public.claims' })).toBeInTheDocument();

    unmount();
    expect(disconnect).toHaveBeenCalled();
  });

  it('renders catalog error alert and handles connection with no snapshots', async () => {
    server.use(
      http.get(`${API_BASE}/snapshots/:id/catalog`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'catalog index unreachable' } },
          { status: 500 },
        ),
      ),
    );
    const { unmount } = renderAppAs('alex.steward', 'catalog');
    const sidebar = screen.getByRole('complementary', { name: /schema and table tree/i });
    expect(await within(sidebar).findByRole('alert')).toHaveTextContent(
      /catalog index unreachable/i,
    );
    const grid = screen.getByTestId('virtualized-column-grid');
    expect(within(grid).getByRole('alert')).toHaveTextContent(
      /unable to display columns because the catalog failed to load\./i,
    );
    unmount();

    server.use(http.get(`${API_BASE}/connections/:id/snapshots`, () => HttpResponse.json([])));
    renderAppAs('alex.steward', 'catalog');
    expect(
      await screen.findByRole('heading', { name: /no snapshot selected/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/schemas and tables appear once a snapshot is discovered/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/tables and columns appear once a snapshot is discovered/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /go to connections & snapshots/i }),
    ).not.toBeInTheDocument();
    expect(
      screen
        .getAllByRole('note')
        .some((n) =>
          /requires operator or admin role to register sources and run discovery scans/i.test(
            n.textContent ?? '',
          ),
        ),
    ).toBe(true);
    const snapSelect = screen.getByLabelText(/^snapshot$/i);
    expect(snapSelect).toBeDisabled();
    expect(within(snapSelect).getByText(/no snapshots discovered/i)).toBeInTheDocument();
  });

  it('exposes valid ARIA table semantics, focusable scroll region, and empty-state row structure', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    const scrollRegion = screen.getByTestId('virtualized-column-grid');
    expect(scrollRegion).toHaveAttribute('role', 'region');
    expect(scrollRegion).toHaveAttribute('tabindex', '0');

    const table = screen.getByRole('table', { name: 'dbo.Patients' });
    expect(table).toHaveAttribute('aria-rowcount', '10');
    expect(table).toHaveAttribute('aria-colcount', '7');

    const rowgroups = within(table).getAllByRole('rowgroup');
    expect(rowgroups).toHaveLength(2);

    const headerRow = within(rowgroups[0]!).getByRole('row');
    expect(headerRow).toHaveAttribute('aria-rowindex', '1');
    const columnHeaders = within(headerRow).getAllByRole('columnheader');
    expect(columnHeaders).toHaveLength(7);
    columnHeaders.forEach((header, idx) => {
      expect(header).toHaveAttribute('aria-colindex', String(idx + 1));
    });

    const dataRows = within(rowgroups[1]!).getAllByRole('row');
    expect(dataRows.length).toBeGreaterThan(0);
    expect(dataRows[0]).toHaveAttribute('aria-rowindex', '2');
    const firstRowCells = within(dataRows[0]!).getAllByRole('cell');
    expect(firstRowCells).toHaveLength(7);
    firstRowCells.forEach((cell, idx) => {
      expect(cell).toHaveAttribute('aria-colindex', String(idx + 1));
    });

    // Filtering to zero columns preserves valid table -> rowgroup -> row -> cell structure.
    const filterInput = screen.getByLabelText(/filter columns by name, type, or label/i);
    await user.type(filterInput, 'no-such-column-xyz');

    expect(table).toHaveAttribute('aria-rowcount', '2');
    for (const child of Array.from(table.children)) {
      expect(child).toHaveAttribute('role', 'rowgroup');
    }
    const emptyRowGroups = within(table).getAllByRole('rowgroup');
    expect(emptyRowGroups).toHaveLength(2);
    const emptyRow = within(emptyRowGroups[1]!).getByRole('row');
    expect(emptyRow).toHaveAttribute('aria-rowindex', '2');
    const emptyCell = within(emptyRow).getByRole('cell');
    expect(emptyCell).toHaveAttribute('aria-colspan', '7');
    expect(emptyCell).toHaveTextContent(/no columns match the current filter/i);
  });

  it('opens and dismisses DetailPopover via keyboard for unsupported_reason and non-empty description', async () => {
    const longDescription =
      'Primary clinical identifier assigned at registration; retained across inpatient and outpatient visits.';
    const unsupportedReason = 'hierarchyid is not decoded yet';

    server.use(
      http.get(`${API_BASE}/snapshots/:id/catalog`, ({ params }) =>
        HttpResponse.json({
          snapshot_id: String(params.id),
          tables: [
            {
              id: '00000000-0000-4000-8005-000000000901',
              schema_name: 'dbo',
              table_name: 'Patients',
              description: 'Synthetic patient demographics',
              estimated_rows: 1000,
              estimated_bytes: 65536,
              primary_key: ['patient_id'],
              foreign_keys: [],
              columns: [
                {
                  id: '00000000-0000-4000-8006-000000000901',
                  name: 'patient_id',
                  ordinal: 1,
                  logical_type: 'int64',
                  native_type: 'bigint',
                  nullable: false,
                  is_primary_key: true,
                  classification_label: 'public',
                  description: null,
                  unsupported_reason: null,
                },
                {
                  id: '00000000-0000-4000-8006-000000000902',
                  name: 'org_node',
                  ordinal: 2,
                  logical_type: 'unsupported',
                  native_type: 'hierarchyid',
                  nullable: true,
                  is_primary_key: false,
                  classification_label: null,
                  description: longDescription,
                  unsupported_reason: unsupportedReason,
                },
              ],
            },
          ],
        }),
      ),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    // Null description renders plain text without an interactive button.
    const table = screen.getByRole('table', { name: 'dbo.Patients' });
    const rows = within(table).getAllByRole('row');
    const patientRowCells = within(rows[1]!).getAllByRole('cell');
    expect(within(patientRowCells[5]!).queryByRole('button')).not.toBeInTheDocument();
    expect(patientRowCells[5]).toHaveTextContent('—');

    // Keyboard open/dismiss of the Column name popover.
    const columnNameButton = within(table).getByRole('button', { name: /^org_node$/i });
    expect(columnNameButton).not.toHaveAttribute('title');
    expect(columnNameButton).toHaveAttribute('aria-expanded', 'false');
    columnNameButton.focus();
    await user.keyboard('{Enter}');
    expect(columnNameButton).toHaveAttribute('aria-expanded', 'true');
    const columnNameDialog = screen.getByRole('dialog', { name: /^column name org_node$/i });
    expect(columnNameDialog).toHaveTextContent('Column name');
    expect(columnNameDialog).toHaveTextContent('org_node');
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /^column name org_node$/i }),
    ).not.toBeInTheDocument();
    expect(columnNameButton).toHaveFocus();

    // Keyboard open/dismiss of the Unsupported badge popover.
    const unsupportedButton = within(table).getByRole('button', { name: /^unsupported$/i });
    expect(unsupportedButton).toHaveAttribute('aria-expanded', 'false');
    unsupportedButton.focus();
    await user.keyboard('{Enter}');

    expect(unsupportedButton).toHaveAttribute('aria-expanded', 'true');
    const unsupportedDialog = screen.getByRole('dialog', {
      name: /unsupported type details for org_node/i,
    });
    expect(unsupportedDialog).toHaveTextContent('Unsupported type');
    expect(unsupportedDialog).toHaveTextContent(unsupportedReason);
    expect(unsupportedDialog).toHaveTextContent('Press Esc to close');

    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /unsupported type details for org_node/i }),
    ).not.toBeInTheDocument();
    expect(unsupportedButton).toHaveAttribute('aria-expanded', 'false');
    expect(unsupportedButton).toHaveFocus();

    // Keyboard open/dismiss of the Documentation popover.
    const docButton = screen.getByRole('button', { name: longDescription });
    expect(docButton).toHaveAttribute('aria-expanded', 'false');
    docButton.focus();
    await user.keyboard(' ');

    expect(docButton).toHaveAttribute('aria-expanded', 'true');
    const docDialog = screen.getByRole('dialog', { name: /documentation for org_node/i });
    expect(docDialog).toHaveTextContent('Documentation');
    expect(docDialog).toHaveTextContent(longDescription);

    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /documentation for org_node/i }),
    ).not.toBeInTheDocument();
    expect(docButton).toHaveAttribute('aria-expanded', 'false');
    expect(docButton).toHaveFocus();
  });

  it('announces debounced filtered column counts without moving focus or announcing grid scroll', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    // Landmark check: one primary navigation, one labeled complementary aside.
    const navs = screen.getAllByRole('navigation');
    expect(navs).toHaveLength(1);
    expect(navs[0]).toHaveAccessibleName('Primary navigation');
    const asides = screen.getAllByRole('complementary');
    expect(asides).toHaveLength(1);
    expect(asides[0]).toHaveAccessibleName('Schema and table tree');

    const announcer = screen.getByTestId('live-announcer');
    expect(announcer).toHaveTextContent('');

    // Select dbo.Encounters (5 columns) and filter by text.
    await user.click(screen.getByRole('button', { name: /Encounters/ }));
    expect(await screen.findByRole('heading', { name: 'dbo.Encounters' })).toBeInTheDocument();

    const filterInput = screen.getByLabelText(/filter columns by name, type, or label/i);
    await user.type(filterInput, 'diagnosis');
    expect(document.activeElement).toBe(filterInput);

    await waitFor(
      () => {
        expect(announcer).toHaveTextContent('Showing 1 of 5 columns');
      },
      { timeout: FILTER_ANNOUNCE_DEBOUNCE_MS + 1000 },
    );
    expect(announcer.textContent).not.toMatch(/DOM rendered/i);
    expect(document.activeElement).toBe(filterInput);

    // Scrolling the virtualized grid must not trigger a new announcement.
    const countAfterFilter = announcer.textContent;
    const grid = screen.getByTestId('virtualized-column-grid');
    fireEvent.scroll(grid, { target: { scrollTop: 200 } });
    await new Promise((resolve) => setTimeout(resolve, FILTER_ANNOUNCE_DEBOUNCE_MS + 50));
    expect(announcer.textContent).toBe(countAfterFilter);

    // Filtering via checkbox also announces the updated column count.
    await user.clear(filterInput);
    await user.click(screen.getByLabelText(/unsupported types only/i));
    await waitFor(
      () => {
        expect(announcer).toHaveTextContent('Showing 0 of 5 columns');
      },
      { timeout: FILTER_ANNOUNCE_DEBOUNCE_MS + 1000 },
    );
  });

  it('renders a structured empty state for a zero-table snapshot without showing filter-empty copy', async () => {
    server.use(
      http.get(`${API_BASE}/snapshots/:id/catalog`, () =>
        HttpResponse.json({
          snapshot_id: '00000000-0000-4000-8004-000000000001',
          tables: [],
        }),
      ),
    );

    renderAppAs('alex.steward', 'catalog');
    expect(
      (await screen.findAllByText(/no tables in this snapshot/i)).length,
    ).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/no columns match your filter/i)).not.toBeInTheDocument();
  });

  it('suppresses filter-empty copy when the catalog query fails and recovers on Retry', async () => {
    const user = userEvent.setup();
    let fail = true;
    server.use(
      http.get(`${API_BASE}/snapshots/:id/catalog`, () => {
        if (fail) {
          return HttpResponse.json(
            { error: { code: 'forbidden', message: 'Catalog index offline' } },
            { status: 403 },
          );
        }
        return undefined;
      }),
    );

    renderAppAs('alex.steward', 'catalog');
    const sidebar = screen.getByRole('complementary', { name: /schema and table tree/i });
    const sidebarAlert = await within(sidebar).findByRole('alert');
    expect(sidebarAlert).toHaveTextContent(/unable to load catalog\./i);
    expect(sidebarAlert).toHaveTextContent(/catalog index offline/i);
    const grid = screen.getByTestId('virtualized-column-grid');
    expect(within(grid).getByRole('alert')).toHaveTextContent(
      /unable to display columns because the catalog failed to load\./i,
    );
    expect(screen.queryByText(/no columns match your filter/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/no tables in this snapshot/i)).not.toBeInTheDocument();

    fail = false;
    server.resetHandlers();
    await user.click(within(sidebar).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
  });

  it('truncates sidebar table names with title tooltip, keeps column badges single-line, and sticks Column cells', async () => {
    renderAppAs('alex.steward', 'catalog');
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    const sidebar = screen.getByRole('complementary', { name: /schema and table tree/i });
    const wideTableButton = within(sidebar).getByRole('button', { name: /WideClinicalRegistry/ });
    const tableNameSpan = within(wideTableButton).getByText('WideClinicalRegistry');
    expect(tableNameSpan).toHaveClass('truncate');
    expect(tableNameSpan).toHaveAttribute('title', 'WideClinicalRegistry');
    expect(tableNameSpan.parentElement).toHaveClass('min-w-0', 'flex-1');

    const colBadge = within(wideTableButton).getByText(/1,040 cols/i);
    expect(colBadge).toHaveClass('shrink-0', 'whitespace-nowrap');

    // Verify Column header and body cells are sticky on the left edge with opaque backgrounds.
    const table = screen.getByRole('table', { name: 'dbo.Patients' });
    const columnHeader = within(table).getByRole('columnheader', { name: 'Column' });
    expect(columnHeader).toHaveClass('sticky', 'left-0', 'bg-slate-50');

    const dataRows = within(table).getAllByRole('row').slice(1);
    expect(dataRows.length).toBeGreaterThan(0);
    const firstRowCells = within(dataRows[0]!).getAllByRole('cell');
    expect(firstRowCells[1]).toHaveClass(
      'sticky',
      'left-0',
      'z-[1]',
      'bg-white',
      'group-hover:bg-slate-50',
    );

    const columnGrid = screen.getByTestId('virtualized-column-grid');
    expect(Number.parseFloat(columnGrid.style.scrollPaddingLeft)).toBeGreaterThanOrEqual(222);
  });

  it('links ClassificationBadge to Classification Queue filtered to the selected column', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
    const table = screen.getByRole('table', { name: 'dbo.Patients' });
    const ssnLink = within(table).getByRole('link', {
      name: /unclassified: review ssn classification/i,
    });
    expect(ssnLink).toHaveAttribute('href', expect.stringContaining('/classifications?'));
    expect(ssnLink.getAttribute('href')).toContain('table=dbo.Patients');
    expect(ssnLink.getAttribute('href')).toContain('column=ssn');

    await user.click(ssnLink);

    expect(
      await screen.findByRole('heading', { name: 'Classification Queue', level: 1 }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/classifications');
    expect(new URLSearchParams(window.location.search).get('table')).toBe('dbo.Patients');
    expect(new URLSearchParams(window.location.search).get('column')).toBe('ssn');
    expect(
      await screen.findByRole('article', {
        name: /classification suggestion for dbo\.Patients\.ssn/i,
      }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('article')).toHaveLength(1);
  });

  it('exposes LoadingStatus with role="status" for catalog tree and nested inside role="cell" for columns', async () => {
    server.use(
      http.get(`${API_BASE}/snapshots/:id/catalog`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return HttpResponse.json({ tables: [] });
      }),
    );

    renderAppAs('alex.steward', 'catalog');
    const treeLoading = await screen.findByText(/loading catalog tree…/i);
    expect(treeLoading).toHaveAttribute('role', 'status');
    expect(treeLoading).toHaveAttribute('aria-live', 'polite');
    expect(treeLoading).toHaveAttribute('aria-atomic', 'true');

    const columnsLoading = screen.getByText(/loading columns…/i);
    expect(columnsLoading).toHaveAttribute('role', 'status');
    expect(columnsLoading).toHaveAttribute('aria-live', 'polite');
    expect(columnsLoading).toHaveAttribute('aria-atomic', 'true');
    expect(columnsLoading.parentElement).toHaveAttribute('role', 'cell');
  });

  it('supports keyboard navigation, roving tabIndex, ARIA tabpanel wiring, and unresolved count badge on Catalog view tabs', async () => {
    const user = userEvent.setup();
    const { unmount } = renderAppAs('alex.steward', 'catalog');

    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    const tablist = screen.getByRole('tablist', { name: 'Catalog view' });
    const treeTab = within(tablist).getByRole('tab', { name: 'Catalog Tree' });
    const changesTab = within(tablist).getByRole('tab', { name: /schema changes/i });

    const countBadge = await within(changesTab).findByTestId('schema-changes-tab-count');
    expect(countBadge).toHaveTextContent('3');

    expect(treeTab).toHaveAttribute('aria-selected', 'true');
    expect(treeTab).toHaveAttribute('tabindex', '0');
    expect(changesTab).toHaveAttribute('aria-selected', 'false');
    expect(changesTab).toHaveAttribute('tabindex', '-1');

    const treePanelId = treeTab.getAttribute('aria-controls');
    const changesPanelId = changesTab.getAttribute('aria-controls');
    expect(treePanelId).toBeTruthy();
    expect(changesPanelId).toBeTruthy();

    const treePanel = document.getElementById(treePanelId!);
    const changesPanel = document.getElementById(changesPanelId!);
    expect(treePanel).toHaveAttribute('role', 'tabpanel');
    expect(treePanel).toHaveAttribute('aria-labelledby', treeTab.id);
    expect(treePanel).toHaveAttribute('tabindex', '0');
    expect(treePanel).not.toHaveAttribute('hidden');
    expect(changesPanel).toHaveAttribute('role', 'tabpanel');
    expect(changesPanel).toHaveAttribute('aria-labelledby', changesTab.id);
    expect(changesPanel).toHaveAttribute('hidden');

    // ArrowRight moves focus and selection to Schema Changes.
    treeTab.focus();
    await user.keyboard('{ArrowRight}');
    expect(changesTab).toHaveFocus();
    expect(changesTab).toHaveAttribute('aria-selected', 'true');
    expect(changesTab).toHaveAttribute('tabindex', '0');
    expect(treeTab).toHaveAttribute('tabindex', '-1');
    expect(await screen.findByRole('heading', { name: /schema changes/i })).toBeInTheDocument();
    expect(changesPanel).not.toHaveAttribute('hidden');
    expect(treePanel).toHaveAttribute('hidden');

    // ArrowLeft returns to Catalog Tree.
    await user.keyboard('{ArrowLeft}');
    expect(treeTab).toHaveFocus();
    expect(treeTab).toHaveAttribute('aria-selected', 'true');
    expect(treeTab).toHaveAttribute('tabindex', '0');
    expect(changesTab).toHaveAttribute('tabindex', '-1');
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    // End jumps to Schema Changes; Home jumps back to Catalog Tree.
    await user.keyboard('{End}');
    expect(changesTab).toHaveFocus();
    expect(changesTab).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('heading', { name: /schema changes/i })).toBeInTheDocument();

    await user.keyboard('{Home}');
    expect(treeTab).toHaveFocus();
    expect(treeTab).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    unmount();

    // When unresolvedChangeCount is 0, omit the badge so schema-changes-tab-count is not rendered.
    server.use(http.get(`${API_BASE}/schema-changes`, () => HttpResponse.json([])));
    renderAppAs('alex.steward', 'catalog');
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
    const zeroChangesTab = screen.getByRole('tab', { name: 'Schema Changes' });
    expect(
      within(zeroChangesTab).queryByTestId('schema-changes-tab-count'),
    ).not.toBeInTheDocument();
  });

  it('filters schema and table tree by schema or table name and searches columns across All Tables', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
    const treeAside = screen.getByRole('complementary', { name: /schema and table tree/i });
    const announcer = screen.getByTestId('live-announcer');

    // Stays silent on initial mount and initial catalog load.
    await new Promise((resolve) => setTimeout(resolve, FILTER_ANNOUNCE_DEBOUNCE_MS + 50));
    expect(announcer).toHaveTextContent('');

    // 1. Search by schema name ("registry") case-insensitively.
    const treeSearch = within(treeAside).getByLabelText(/filter schemas and tables/i);
    await user.type(treeSearch, 'REGISTRY');
    expect(within(treeAside).getByTestId('catalog-table-match-count')).toHaveTextContent(
      /showing 1 of/i,
    );
    await waitFor(
      () => {
        expect(announcer).toHaveTextContent(/showing 1 of \d+ tables/i);
      },
      { timeout: FILTER_ANNOUNCE_DEBOUNCE_MS + 1000 },
    );
    expect(
      within(treeAside).getByRole('button', { name: /WideClinicalRegistry/i }),
    ).toBeInTheDocument();
    expect(within(treeAside).queryByRole('button', { name: /Patients/i })).not.toBeInTheDocument();

    // Search matching nothing shows empty filter state and announces 0 matches.
    await user.clear(treeSearch);
    await user.type(treeSearch, 'no-such-table');
    expect(within(treeAside).getByText(/no tables match/i)).toBeInTheDocument();
    await waitFor(
      () => {
        expect(announcer).toHaveTextContent(/showing 0 of \d+ tables/i);
      },
      { timeout: FILTER_ANNOUNCE_DEBOUNCE_MS + 1000 },
    );
    await user.clear(treeSearch);

    // 2. Toggle All Tables mode and search a column that exists across multiple tables ("patient_id").
    const allTablesBtn = within(treeAside).getByRole('button', { name: /^all tables$/i });
    expect(allTablesBtn).toHaveAttribute('aria-pressed', 'false');
    await user.click(allTablesBtn);
    expect(allTablesBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('heading', { name: 'All Tables' })).toBeInTheDocument();

    const grid = screen.getByTestId('virtualized-column-grid');
    expect(within(grid).getByRole('columnheader', { name: 'Table' })).toBeInTheDocument();

    const columnFilterInput = screen.getByLabelText(/filter columns by name, type, or label/i);
    await user.type(columnFilterInput, 'patient_id');

    // Multiple tables have patient_id (e.g., dbo.Patients and dbo.Encounters).
    const patientsBadge = await within(grid).findByRole('button', { name: 'dbo.Patients' });
    const encountersBadge = within(grid).getByRole('button', { name: 'dbo.Encounters' });
    expect(patientsBadge).toBeInTheDocument();
    expect(encountersBadge).toBeInTheDocument();

    // 3. Clicking a table badge focuses that table in the schema tree and exits All Tables mode.
    await user.click(encountersBadge);
    expect(await screen.findByRole('heading', { name: 'dbo.Encounters' })).toBeInTheDocument();
    expect(allTablesBtn).toHaveAttribute('aria-pressed', 'false');
    expect(within(treeAside).getByRole('button', { name: /Encounters/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('starts GET /api/snapshots/{id}/catalog before GET /api/connections/{id}/snapshots resolves on cold load', async () => {
    let snapshotsResolved = false;
    let catalogStartedBeforeSnapshotsResolved = false;
    let releaseSnapshots: (() => void) | undefined;
    const snapshotsGate = new Promise<void>((resolve) => {
      releaseSnapshots = resolve;
    });

    server.use(
      http.get(`${API_BASE}/connections`, async () => {
        await delay(60);
        return HttpResponse.json([
          {
            id: 'conn-one-hop',
            name: 'one-hop-clinical',
            kind: 'mssql-bak',
            config: { bucket: 's3://one-hop' },
            secret_id: null,
            created_at: '2026-12-01T00:00:00Z',
            latest_snapshot_id: 'snap-one-hop',
          },
        ]);
      }),
      http.get(`${API_BASE}/connections/conn-one-hop/snapshots`, async () => {
        await snapshotsGate;
        snapshotsResolved = true;
        return HttpResponse.json([
          {
            id: 'snap-one-hop',
            connection_id: 'conn-one-hop',
            snapshot_key: 'nightly-2026-12-10.bak',
            database_name: 'OneHopDB',
            discovered_at: '2026-12-10T00:00:00Z',
          },
        ]);
      }),
      http.get(`${API_BASE}/snapshots/snap-one-hop/catalog`, async () => {
        catalogStartedBeforeSnapshotsResolved = !snapshotsResolved;
        await delay(60);
        return HttpResponse.json({
          snapshot: {
            id: 'snap-one-hop',
            connection_id: 'conn-one-hop',
            snapshot_key: 'nightly-2026-12-10.bak',
            database_name: 'OneHopDB',
            discovered_at: '2026-12-10T00:00:00Z',
          },
          tables: [
            {
              id: 'tbl-one-hop',
              schema_name: 'dbo',
              table_name: 'OneHopPatients',
              row_count_estimate: 10,
              primary_key: [],
              columns: [],
              foreign_keys: [],
            },
          ],
        });
      }),
    );

    renderAppAs('alex.steward', 'catalog');

    // Catalog renders while GET /api/connections/conn-one-hop/snapshots is still blocked.
    expect(await screen.findByRole('heading', { name: 'dbo.OneHopPatients' })).toBeInTheDocument();
    expect(catalogStartedBeforeSnapshotsResolved).toBe(true);
    expect(snapshotsResolved).toBe(false);

    releaseSnapshots?.();
    await waitFor(() => {
      expect(screen.getByLabelText(/^snapshot$/i)).toHaveValue('snap-one-hop');
    });
  });

  it('renders connection-aware onboarding CTA for operators when no connections exist', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/connections`, () => HttpResponse.json([])));

    renderAppAs('riley.operator', 'catalog');

    const treeAside = screen.getByRole('complementary', { name: /schema and table tree/i });
    expect(
      await within(treeAside).findByRole('heading', { name: /no snapshot selected/i }),
    ).toBeInTheDocument();
    expect(
      within(treeAside).getByText(
        /register a source connection and discover a snapshot to browse schemas and tables\./i,
      ),
    ).toBeInTheDocument();

    const grid = screen.getByTestId('virtualized-column-grid');
    expect(
      within(grid).getByText(
        /register a source connection and discover a snapshot to inspect tables and columns\./i,
      ),
    ).toBeInTheDocument();

    const goButton = within(treeAside).getByRole('button', {
      name: /go to connections & snapshots/i,
    });
    await user.click(goButton);

    expect(
      await screen.findByRole('heading', { level: 1, name: /connections & snapshots/i }),
    ).toBeInTheDocument();
  });

  it('renders read-only RBAC guidance without Connections CTA for viewers when no connections exist', async () => {
    server.use(http.get(`${API_BASE}/connections`, () => HttpResponse.json([])));

    renderAppAs('pat.viewer', 'catalog');

    const treeAside = screen.getByRole('complementary', { name: /schema and table tree/i });
    expect(
      await within(treeAside).findByRole('heading', { name: /no snapshot selected/i }),
    ).toBeInTheDocument();
    expect(
      within(treeAside).getByText(
        /schemas and tables appear once a source connection is registered and a snapshot is discovered\./i,
      ),
    ).toBeInTheDocument();
    expect(
      within(treeAside).queryByRole('button', { name: /go to connections & snapshots/i }),
    ).not.toBeInTheDocument();
    expect(
      within(treeAside)
        .getAllByRole('note')
        .some((n) =>
          /requires operator or admin role to register sources and run discovery scans/i.test(
            n.textContent ?? '',
          ),
        ),
    ).toBe(true);

    const grid = screen.getByTestId('virtualized-column-grid');
    expect(
      within(grid).getByText(
        /tables and columns appear once a source connection is registered and a snapshot is discovered\./i,
      ),
    ).toBeInTheDocument();
  });

  it('renders permission-aware onboarding empty state in the Schema Changes tab when no connections exist', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/connections`, () => HttpResponse.json([])));

    // Viewer sees RBAC guidance without CTA.
    const { unmount } = renderAppAs('pat.viewer', 'catalog');
    await screen.findByRole('heading', { name: /no snapshot selected/i });
    await user.click(screen.getByRole('tab', { name: /schema changes/i }));

    expect(
      await screen.findByText(
        /schema changes appear once a source connection is registered and a snapshot is discovered\./i,
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /go to connections & snapshots/i }),
    ).not.toBeInTheDocument();
    expect(
      screen
        .getAllByRole('note')
        .some((n) =>
          /requires operator or admin role to register sources and run discovery scans/i.test(
            n.textContent ?? '',
          ),
        ),
    ).toBe(true);
    unmount();

    // Operator gets working Go to Connections & Snapshots CTA.
    renderAppAs('riley.operator', 'catalog');
    await screen.findByRole('heading', { name: /no snapshot selected/i });
    await user.click(screen.getByRole('tab', { name: /schema changes/i }));

    expect(
      await screen.findByText(
        /register a source connection and discover a snapshot to review schema changes\./i,
      ),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /go to connections & snapshots/i }));
    expect(
      await screen.findByRole('heading', { level: 1, name: /connections & snapshots/i }),
    ).toBeInTheDocument();
  });

  it('does not flash the empty-deployment CTA while connections are still loading', async () => {
    let releaseConnections: (() => void) | undefined;
    const connectionsGate = new Promise<void>((resolve) => {
      releaseConnections = resolve;
    });

    server.use(
      http.get(`${API_BASE}/connections`, async () => {
        await connectionsGate;
        return HttpResponse.json([]);
      }),
    );

    renderAppAs('riley.operator', 'catalog');

    expect(
      screen.queryByRole('heading', { name: /no snapshot selected/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /go to connections & snapshots/i }),
    ).not.toBeInTheDocument();

    releaseConnections?.();
    expect(
      await screen.findByRole('button', { name: /go to connections & snapshots/i }),
    ).toBeInTheDocument();
  });

  it('adds pl-3 gutter clearance after the sticky column in single-table and All Tables modes', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    const grid = screen.getByTestId('virtualized-column-grid');
    const typesHeader = within(grid).getByRole('columnheader', { name: /logical \/ native type/i });
    expect(typesHeader).toHaveClass('pl-3', 'pr-2');

    const table = within(grid).getByRole('table', { name: 'dbo.Patients' });
    const firstDataRow = within(within(table).getAllByRole('rowgroup')[1]!).getAllByRole('row')[0]!;
    const firstRowCells = within(firstDataRow).getAllByRole('cell');
    expect(firstRowCells[2]).toHaveClass('pl-3', 'pr-2', 'min-w-0');

    // Switch to All Tables mode: sticky column becomes Table, so Column gets pl-3 pr-2 clearance.
    const treeAside = screen.getByRole('complementary', { name: /schema and table tree/i });
    await user.click(within(treeAside).getByRole('button', { name: /^all tables$/i }));
    expect(screen.getByRole('heading', { name: 'All Tables' })).toBeInTheDocument();

    const allTablesGrid = screen.getByTestId('virtualized-column-grid');
    const columnHeader = within(allTablesGrid).getByRole('columnheader', { name: /^column$/i });
    expect(columnHeader).toHaveClass('pl-3', 'pr-2');
    const allTablesTypesHeader = within(allTablesGrid).getByRole('columnheader', {
      name: /logical \/ native type/i,
    });
    expect(allTablesTypesHeader).not.toHaveClass('pl-3');

    const allTablesTable = within(allTablesGrid).getByRole('table', { name: 'All Tables' });
    const allTablesFirstRow = within(
      within(allTablesTable).getAllByRole('rowgroup')[1]!,
    ).getAllByRole('row')[0]!;
    const allTablesCells = within(allTablesFirstRow).getAllByRole('cell');
    expect(allTablesCells[1]).toHaveClass('pl-3', 'pr-2', 'min-w-0');
    expect(allTablesCells[2]).not.toHaveClass('pl-3');
  });

  it('hides summary count badges during loading and catalog errors and recovers via inline column Retry', async () => {
    const user = userEvent.setup();
    let releaseInitial: (() => void) | undefined;
    let releaseRetry: (() => void) | undefined;
    let attempt = 0;

    server.use(
      http.get(`${API_BASE}/snapshots/:id/catalog`, async () => {
        attempt += 1;
        if (attempt === 1) {
          await new Promise<void>((resolve) => {
            releaseInitial = resolve;
          });
          return HttpResponse.json(
            { error: { code: 'forbidden', message: 'Catalog service unavailable' } },
            { status: 403 },
          );
        }
        await new Promise<void>((resolve) => {
          releaseRetry = resolve;
        });
        return undefined;
      }),
    );

    renderAppAs('alex.steward', 'catalog');

    // Loading state hides both zero count badges.
    expect(await screen.findByText(/loading columns…/i)).toBeInTheDocument();
    expect(screen.queryByText(/tables discovered/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/showing 0 of 0 columns/i)).not.toBeInTheDocument();

    // Wait for the catalog request to start, then release first attempt -> catalog error state.
    await waitFor(() => {
      expect(attempt).toBe(1);
    });
    releaseInitial?.();
    expect(await screen.findByRole('heading', { name: 'Catalog unavailable' })).toBeInTheDocument();
    expect(screen.queryByText(/tables discovered/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/showing 0 of 0 columns/i)).not.toBeInTheDocument();
    const sidebar = screen.getByRole('complementary', { name: /schema and table tree/i });
    expect(within(sidebar).getByRole('alert')).toHaveTextContent(/catalog service unavailable/i);

    // Inline Retry button in column grid triggers refetch while keeping counts hidden.
    const grid = screen.getByTestId('virtualized-column-grid');
    expect(within(grid).getByRole('alert')).toHaveTextContent(
      /unable to display columns because the catalog failed to load\./i,
    );
    const columnRetryButton = within(grid).getByRole('button', { name: /^retry$/i });
    await user.click(columnRetryButton);

    await waitFor(() => {
      expect(attempt).toBe(2);
    });
    expect(await within(grid).findByText(/loading columns…/i)).toBeInTheDocument();
    expect(screen.queryByText(/tables discovered/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/showing 0 of 0 columns/i)).not.toBeInTheDocument();

    // Release retry -> loaded catalog restores truthful count badges.
    server.resetHandlers();
    releaseRetry?.();
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
    expect(screen.getByText(/tables discovered/i)).toBeInTheDocument();
    expect(screen.getByText('Showing 9 of 9 columns')).toBeInTheDocument();
  });

  it('keeps inline Retry focusable with aria-disabled/aria-busy while retrying and restores focus on recovery', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const baseProps = {
      selection: { connectionId: 'conn-1', snapshotId: 'snap-1' },
      tables: [],
      activeTable: undefined,
      allTablesMode: false,
      isLoading: false,
      onRetry,
      announceDebounceMs: FILTER_ANNOUNCE_DEBOUNCE_MS,
      onSelectTable: vi.fn(),
    };

    const { rerender } = render(
      <LiveAnnouncerProvider>
        <CatalogColumnPanel
          {...baseProps}
          error={new Error('Catalog service unavailable')}
          isRetrying={false}
        />
      </LiveAnnouncerProvider>,
    );

    const grid = screen.getByTestId('virtualized-column-grid');
    expect(within(grid).getByRole('alert')).toHaveTextContent(
      /unable to display columns because the catalog failed to load\./i,
    );
    const retryButton = within(grid).getByRole('button', { name: /^retry$/i });
    await user.click(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(retryButton).toHaveFocus();

    // Transition to in-flight retry: button stays mounted and focused with aria-disabled/aria-busy.
    rerender(
      <LiveAnnouncerProvider>
        <CatalogColumnPanel
          {...baseProps}
          error={new Error('Catalog service unavailable')}
          isRetrying={true}
        />
      </LiveAnnouncerProvider>,
    );

    const retryingButton = within(grid).getByRole('button', { name: /retrying…/i });
    expect(retryingButton).toHaveFocus();
    expect(retryingButton).not.toBeDisabled();
    expect(retryingButton).toHaveAttribute('aria-disabled', 'true');
    expect(retryingButton).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByText(/showing 0 of 0 columns/i)).not.toBeInTheDocument();

    // Duplicate click while in flight is ignored.
    await user.click(retryingButton);
    expect(onRetry).toHaveBeenCalledTimes(1);

    // Recovery unmounts the inline error banner and restores focus to the column search input.
    rerender(
      <LiveAnnouncerProvider>
        <CatalogColumnPanel {...baseProps} error={null} isRetrying={false} />
      </LiveAnnouncerProvider>,
    );

    expect(within(grid).queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/filter columns by name, type, or label/i)).toHaveFocus();
  });

  it('shows unavailable states without select-snapshot prompts when connections fail to load', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'Connections store unreachable' } },
          { status: 500 },
        ),
      ),
    );

    renderAppAs('alex.steward', 'catalog');

    // SnapshotPicker owns the single alert region.
    const alerts = await screen.findAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent(/connections store unreachable/i);

    const treeAside = screen.getByRole('complementary', { name: /schema and table tree/i });
    const grid = screen.getByTestId('virtualized-column-grid');
    expect(within(treeAside).queryByText(/select a snapshot/i)).not.toBeInTheDocument();
    expect(within(grid).queryByText(/select a snapshot/i)).not.toBeInTheDocument();
    expect(within(treeAside).getByText(/catalog unavailable/i)).toBeInTheDocument();
    expect(screen.queryByText(/tables discovered/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/showing 0 of 0 columns/i)).not.toBeInTheDocument();

    // Schema Changes tab also avoids contradictory select-snapshot prompt.
    await user.click(screen.getByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText(/schema changes unavailable/i)).toBeInTheDocument();
    expect(screen.queryByText(/select a snapshot/i)).not.toBeInTheDocument();
  });

  it('shows unavailable states without select-snapshot prompts when snapshots fail to load', async () => {
    server.use(
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([
          {
            id: 'conn-err',
            name: 'broken-snapshots-conn',
            kind: 'mssql-bak',
            config: { bucket: 's3://broken' },
            secret_id: null,
            created_at: '2026-12-01T00:00:00Z',
            latest_snapshot_id: null,
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/conn-err/snapshots`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'Snapshot listing failed' } },
          { status: 500 },
        ),
      ),
    );

    renderAppAs('alex.steward', 'catalog');
    const snapAlerts = await screen.findAllByRole('alert');
    expect(snapAlerts).toHaveLength(1);
    expect(snapAlerts[0]).toHaveTextContent(/snapshot listing failed/i);

    const snapAside = screen.getByRole('complementary', { name: /schema and table tree/i });
    const snapGrid = screen.getByTestId('virtualized-column-grid');
    expect(within(snapAside).queryByText(/select a snapshot/i)).not.toBeInTheDocument();
    expect(within(snapGrid).queryByText(/select a snapshot/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/tables discovered/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/showing 0 of 0 columns/i)).not.toBeInTheDocument();
  });

  it('provides one-click Clear filter buttons in filtered-empty table and column states', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    // Filtered-empty state in CatalogSchemaSidebar.
    const treeAside = screen.getByRole('complementary', { name: /schema and table tree/i });
    const tableSearch = within(treeAside).getByLabelText(/filter schemas and tables/i);
    await user.type(tableSearch, 'nonexistent-table-xyz');
    expect(within(treeAside).getByText(/no tables match/i)).toBeInTheDocument();

    await user.click(within(treeAside).getByRole('button', { name: /clear filter/i }));
    expect(tableSearch).toHaveValue('');
    expect(tableSearch).toHaveFocus();
    expect(within(treeAside).getByRole('button', { name: /Patients/i })).toBeInTheDocument();

    // Filtered-empty state in CatalogColumnPanel (both text filter and unsupportedOnly).
    const columnSearch = screen.getByLabelText(/filter columns by name, type, or label/i);
    const unsupportedCheckbox = screen.getByLabelText(/unsupported types only/i);
    await user.type(columnSearch, 'nonexistent-column-xyz');
    await user.click(unsupportedCheckbox);

    const grid = screen.getByTestId('virtualized-column-grid');
    expect(within(grid).getByText(/no columns match the current filter/i)).toBeInTheDocument();

    await user.click(within(grid).getByRole('button', { name: /clear filter/i }));
    expect(columnSearch).toHaveValue('');
    expect(columnSearch).toHaveFocus();
    expect(unsupportedCheckbox).not.toBeChecked();
    expect(screen.getByText('Showing 9 of 9 columns')).toBeInTheDocument();
  });

  it('persists columnFilter and unsupportedOnly across tables, All Tables mode, and same-connection snapshots, and resets on connection switch', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    // Apply filters on dbo.Patients, then switch to dbo.Encounters.
    await user.type(screen.getByLabelText(/filter columns by name, type, or label/i), 'ssn');
    await user.click(screen.getByLabelText(/unsupported types only/i));
    expect(screen.getByLabelText(/filter columns by name, type, or label/i)).toHaveValue('ssn');
    expect(screen.getByLabelText(/unsupported types only/i)).toBeChecked();

    await user.click(screen.getByRole('button', { name: /Encounters/ }));
    expect(await screen.findByRole('heading', { name: 'dbo.Encounters' })).toBeInTheDocument();
    expect(screen.getByLabelText(/filter columns by name, type, or label/i)).toHaveValue('ssn');
    expect(screen.getByLabelText(/unsupported types only/i)).toBeChecked();

    // Toggle All Tables mode; active filters persist.
    const treeAside = screen.getByRole('complementary', { name: /schema and table tree/i });
    await user.click(within(treeAside).getByRole('button', { name: /^all tables$/i }));
    expect(screen.getByRole('heading', { name: 'All Tables' })).toBeInTheDocument();
    expect(screen.getByLabelText(/filter columns by name, type, or label/i)).toHaveValue('ssn');
    expect(screen.getByLabelText(/unsupported types only/i)).toBeChecked();

    // Switch snapshot within the same connection; active filters persist.
    const snapSelect = screen.getByLabelText(/^snapshot$/i);
    await user.selectOptions(snapSelect, SNAP_CLINICAL_FULL);
    await waitFor(() => {
      expect(snapSelect).toHaveValue(SNAP_CLINICAL_FULL);
    });
    expect(screen.getByLabelText(/filter columns by name, type, or label/i)).toHaveValue('ssn');
    expect(screen.getByLabelText(/unsupported types only/i)).toBeChecked();

    // Switch to a different connection; CatalogColumnPanel remounts and resets all filters.
    const connSelect = screen.getByLabelText(/^connection$/i);
    await user.selectOptions(connSelect, CONN_CLAIMS);
    expect(await within(treeAside).findByRole('button', { name: /claims/i })).toBeInTheDocument();
    expect(screen.getByLabelText(/filter columns by name, type, or label/i)).toHaveValue('');
    expect(screen.getByLabelText(/unsupported types only/i)).not.toBeChecked();
  });

  it('filters columns with single and multi-facet AND/OR combinations, live match counts, and popover search', async () => {
    server.use(
      http.get(`${API_BASE}/snapshots/:id/catalog`, ({ params }) =>
        HttpResponse.json({
          snapshot_id: String(params.id),
          tables: [
            {
              id: '00000000-0000-4000-8005-000000000951',
              schema_name: 'dbo',
              table_name: 'Encounters',
              description: 'Clinical encounter records',
              estimated_rows: 1000,
              estimated_bytes: 65536,
              primary_key: ['encounter_id'],
              foreign_keys: [
                {
                  constraint_name: 'fk_encounters_patient',
                  columns: ['patient_id'],
                  referenced_schema: 'dbo',
                  referenced_table: 'Patients',
                  referenced_columns: ['patient_id'],
                },
              ],
              columns: [
                {
                  id: '00000000-0000-4000-8006-000000000951',
                  name: 'encounter_id',
                  ordinal: 1,
                  logical_type: 'int64',
                  native_type: 'bigint',
                  nullable: false,
                  is_primary_key: true,
                  classification_label: 'public',
                  description: 'Encounter PK',
                  unsupported_reason: null,
                },
                {
                  id: '00000000-0000-4000-8006-000000000952',
                  name: 'patient_id',
                  ordinal: 2,
                  logical_type: 'int64',
                  native_type: 'bigint',
                  nullable: false,
                  is_primary_key: false,
                  classification_label: 'phi.direct',
                  description: 'Patient FK',
                  unsupported_reason: null,
                },
                {
                  id: '00000000-0000-4000-8006-000000000953',
                  name: 'ssn_snapshot',
                  ordinal: 3,
                  logical_type: 'string',
                  native_type: 'varchar(11)',
                  nullable: true,
                  is_primary_key: false,
                  classification_label: 'phi.direct',
                  description: 'Captured SSN',
                  unsupported_reason: null,
                },
                {
                  id: '00000000-0000-4000-8006-000000000954',
                  name: 'admit_zip',
                  ordinal: 4,
                  logical_type: 'string',
                  native_type: 'varchar(10)',
                  nullable: true,
                  is_primary_key: false,
                  classification_label: 'phi.quasi',
                  description: 'Admission ZIP',
                  unsupported_reason: null,
                },
                {
                  id: '00000000-0000-4000-8006-000000000955',
                  name: 'legacy_blob',
                  ordinal: 5,
                  logical_type: 'unsupported',
                  native_type: 'xml',
                  nullable: true,
                  is_primary_key: false,
                  classification_label: null,
                  description: 'Unclassified XML payload',
                  unsupported_reason: 'xml is not supported',
                },
              ],
            },
          ],
        }),
      ),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    expect(await screen.findByRole('heading', { name: 'dbo.Encounters' })).toBeInTheDocument();
    expect(screen.getByText('Showing 5 of 5 columns')).toBeInTheDocument();

    const filtersButton = screen.getByRole('button', { name: /^filters$/i });
    expect(filtersButton).toHaveAttribute('aria-expanded', 'false');

    await user.click(filtersButton);
    expect(filtersButton).toHaveAttribute('aria-expanded', 'true');

    const popover = screen.getByRole('dialog', { name: /filter columns/i });
    const facetSearch = within(popover).getByLabelText(/search filters/i);
    expect(facetSearch).toHaveFocus();

    // Missing classification_label is mapped to Unclassified.
    const classificationGroup = within(popover).getByRole('group', { name: /^classification$/i });
    expect(within(classificationGroup).getByLabelText(/unclassified/i)).toHaveAccessibleDescription(
      '1',
    );
    expect(within(classificationGroup).getByLabelText(/direct phi/i)).toHaveAccessibleDescription(
      '2',
    );

    // Single-facet selection: Direct PHI (2 columns: patient_id, ssn_snapshot).
    await user.click(within(classificationGroup).getByLabelText(/direct phi/i));
    expect(screen.getByText('Showing 2 of 5 columns')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /filters 1 active filter/i })).toBeInTheDocument();

    // Live match counts in other groups reflect the active Classification filter.
    const keyRoleGroup = within(popover).getByRole('group', { name: /^key role$/i });
    expect(within(keyRoleGroup).getByLabelText(/foreign key/i)).toHaveAccessibleDescription('1');
    expect(within(keyRoleGroup).getByLabelText(/non-key/i)).toHaveAccessibleDescription('1');
    expect(within(keyRoleGroup).getByLabelText(/primary key/i)).toHaveAccessibleDescription('0');

    // Within-group OR: add Quasi-Identifier -> 3 columns (patient_id, ssn_snapshot, admit_zip).
    await user.click(within(classificationGroup).getByLabelText(/quasi-identifier/i));
    expect(screen.getByText('Showing 3 of 5 columns')).toBeInTheDocument();
    expect(within(keyRoleGroup).getByLabelText(/non-key/i)).toHaveAccessibleDescription('2');

    // Across-group AND: add Nullability = NULL -> 2 columns (ssn_snapshot, admit_zip).
    const nullabilityGroup = within(popover).getByRole('group', { name: /^nullability$/i });
    await user.click(within(nullabilityGroup).getByLabelText(/^null$/i));
    expect(screen.getByText('Showing 2 of 5 columns')).toBeInTheDocument();

    // Popover search narrows visible facet options and restores when cleared.
    await user.type(facetSearch, 'foreign');
    expect(within(popover).getByLabelText(/foreign key/i)).toBeInTheDocument();
    expect(within(popover).queryByLabelText(/direct phi/i)).not.toBeInTheDocument();
    await user.clear(facetSearch);
    await user.type(facetSearch, 'nonexistent-facet-xyz');
    expect(within(popover).getByText(/no filters match/i)).toBeInTheDocument();
    await user.clear(facetSearch);

    // Escape closes the popover and restores focus to the Filters button.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: /filter columns/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /filters 3 active filters/i })).toHaveFocus();
  });

  it('syncs Unsupported types only with Compatibility facet, removes chips, and clears all filters', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    // Checking Unsupported types only activates Compatibility: Unsupported chip and Filters count.
    const unsupportedCheckbox = screen.getByLabelText(/unsupported types only/i);
    await user.click(unsupportedCheckbox);
    expect(unsupportedCheckbox).toBeChecked();

    const chipsRegion = screen.getByRole('region', { name: /active column filters/i });
    expect(within(chipsRegion).getByText('Compatibility: Unsupported')).toBeInTheDocument();
    const filtersButton = screen.getByRole('button', { name: /filters 1 active filter/i });

    // Opening Filters popover shows Compatibility -> Unsupported checked.
    await user.click(filtersButton);
    const popover = screen.getByRole('dialog', { name: /filter columns/i });
    const compatibilityGroup = within(popover).getByRole('group', { name: /^compatibility$/i });
    expect(within(compatibilityGroup).getByLabelText(/^unsupported$/i)).toBeChecked();

    // Add a Classification filter too, then close via Done button (restoring focus to Filters).
    const classificationGroup = within(popover).getByRole('group', { name: /^classification$/i });
    await user.click(within(classificationGroup).getByLabelText(/direct phi/i));
    await user.click(within(popover).getByRole('button', { name: /^done$/i }));
    expect(screen.queryByRole('dialog', { name: /filter columns/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /filters 2 active filters/i })).toHaveFocus();

    // Remove the Compatibility chip -> Unsupported types only unchecks automatically.
    await user.click(screen.getByRole('button', { name: /remove compatibility: unsupported/i }));
    expect(unsupportedCheckbox).not.toBeChecked();
    expect(screen.getByText('Showing 2 of 9 columns')).toBeInTheDocument();

    // Clear all filters removes remaining chips and restores focus to Filters button.
    await user.click(screen.getByRole('button', { name: /clear all filters/i }));
    expect(
      screen.queryByRole('region', { name: /active column filters/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByText('Showing 9 of 9 columns')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^filters$/i })).toHaveFocus();
  });

  it('filters by foreign key and classification in All Tables mode, persists facets across mode switches, and resets on connection switch', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    const treeAside = screen.getByRole('complementary', { name: /schema and table tree/i });
    await user.click(within(treeAside).getByRole('button', { name: /^all tables$/i }));
    expect(screen.getByRole('heading', { name: 'All Tables' })).toBeInTheDocument();

    // Open Filters in All Tables mode and filter to Foreign key columns.
    await user.click(screen.getByRole('button', { name: /^filters$/i }));
    const popover = screen.getByRole('dialog', { name: /filter columns/i });
    const keyRoleGroup = within(popover).getByRole('group', { name: /^key role$/i });
    await user.click(within(keyRoleGroup).getByLabelText(/foreign key/i));

    const table = screen.getByRole('table', { name: 'All Tables' });
    expect(within(table).getByText('patient_id')).toBeInTheDocument();
    expect(screen.getByText('Key Role: Foreign key')).toBeInTheDocument();

    // Switching back to a single table closes the popover while keeping active facets intact.
    await user.click(within(treeAside).getByRole('button', { name: /Patients/i }));
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: /filter columns/i })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: /active column filters/i })).toBeInTheDocument();
    expect(screen.getByText('Key Role: Foreign key')).toBeInTheDocument();
    expect(screen.getByText('No columns match the current filter.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^clear filter$/i })).toBeInTheDocument();

    // Switching connections resets all active facet filters.
    await user.selectOptions(screen.getByLabelText(/^connection$/i), CONN_CLAIMS);
    expect(await screen.findByRole('heading', { name: 'public.claims' })).toBeInTheDocument();
    expect(
      screen.queryByRole('region', { name: /active column filters/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^filters$/i })).toBeInTheDocument();
  });

  it('uses a keyboard-scrollable options region, returns focus on Clear all, and repositions on nested scroll', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    const filtersButton = screen.getByRole('button', { name: /^filters$/i });
    let triggerTop = 100;
    vi.spyOn(filtersButton, 'getBoundingClientRect').mockImplementation(() => ({
      top: triggerTop,
      bottom: triggerTop + 32,
      left: 200,
      right: 290,
      width: 90,
      height: 32,
      x: 200,
      y: triggerTop,
      toJSON: () => ({}),
    }));

    await user.click(filtersButton);
    const popover = screen.getByRole('dialog', { name: /filter columns/i });

    // Popover options list is rendered as a keyboard-focusable ScrollableRegion.
    const optionsRegion = within(popover).getByRole('region', { name: /filter options/i });
    expect(optionsRegion).toHaveAttribute('tabindex', '0');

    // Capture-phase scroll listener repositions the popover when a nested container scrolls.
    expect(popover.style.top).toBe('140px');
    triggerTop = 180;
    const nestedScroller = screen.getByTestId('virtualized-column-grid');
    fireEvent.scroll(nestedScroller);
    expect(popover.style.top).toBe('220px');

    // Clear all inside the popover disables itself and returns focus to Search filters.
    const classificationGroup = within(popover).getByRole('group', { name: /^classification$/i });
    await user.click(within(classificationGroup).getByLabelText(/direct phi/i));
    const clearAllButton = within(popover).getByRole('button', { name: /^clear all$/i });
    expect(clearAllButton).toBeEnabled();

    await user.click(clearAllButton);
    expect(clearAllButton).toBeDisabled();
    expect(within(popover).getByLabelText(/search filters/i)).toHaveFocus();
  });

  it('triggers inline source schema refresh, monitors active status, prevents duplicate triggers, and loads the completed snapshot in place', async () => {
    const user = userEvent.setup();
    let discoverCount = 0;
    const freshSnapshotId = '00000000-0000-4000-8004-000000000777';
    const freshJobId = '00000000-0000-4000-8019-000000000777';
    let currentJob: DiscoveryJob | null = null;
    let includeFreshSnapshot = false;

    server.use(
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json(currentJob ? [currentJob] : []),
      ),
      http.post(`${API_BASE}/connections/${CONN_CLINICAL}/discover`, () => {
        discoverCount += 1;
        currentJob = {
          id: freshJobId,
          connection_id: CONN_CLINICAL,
          status: 'leased',
          trigger_source: 'manual',
          requested_by: '00000000-0000-4000-8001-000000000002',
          lease_owner: 'worker-01',
          lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
          snapshot_id: null,
          tables_discovered: 0,
          suggestions_registered: 0,
          error_detail: null,
          created_at: new Date().toISOString(),
          started_at: new Date().toISOString(),
          finished_at: null,
        };
        return HttpResponse.json(currentJob, { status: 202 });
      }),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () => {
        if (!includeFreshSnapshot) return undefined;
        return HttpResponse.json([
          {
            id: freshSnapshotId,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'snap-2026-12-25-fresh.bak',
            database_name: 'ClinicalDB',
            discovered_at: '2026-12-25T16:00:00Z',
          },
          {
            id: SNAP_CLINICAL_FULL,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'full-2026-12-01.bak',
            database_name: 'ClinicalDB',
            discovered_at: '2026-12-01T02:00:00Z',
          },
        ]);
      }),
      http.get(`${API_BASE}/snapshots/${freshSnapshotId}/catalog`, () =>
        HttpResponse.json({
          snapshot: {
            id: freshSnapshotId,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'snap-2026-12-25-fresh.bak',
            database_name: 'ClinicalDB',
            discovered_at: '2026-12-25T16:00:00Z',
          },
          tables: [
            {
              id: '00000000-0000-4000-8005-000000000777',
              schema_name: 'dbo',
              table_name: 'FreshAdmissions',
              description: 'Newly discovered admissions table',
              row_count_estimate: 42,
              primary_key: ['admission_id'],
              foreign_keys: [],
              columns: [
                {
                  id: '00000000-0000-4000-8006-000000000777',
                  name: 'admission_id',
                  ordinal: 1,
                  logical_type: 'int64',
                  native_type: 'bigint',
                  nullable: false,
                  is_primary_key: true,
                  classification_label: 'public',
                  description: null,
                  unsupported_reason: null,
                },
              ],
            },
          ],
        }),
      ),
    );

    renderAppAs('riley.operator', 'catalog');
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    const refreshButton = screen.getByRole('button', { name: /refresh source schema/i });
    expect(refreshButton).toBeEnabled();

    await user.click(refreshButton);
    expect(discoverCount).toBe(1);

    // Active leased status strip renders with Cancel Scan and disables duplicate triggers.
    const statusStrip = await screen.findByTestId('catalog-discovery-status-strip');
    expect(within(statusStrip).getByRole('status')).toHaveTextContent(
      /scanning source via worker-01/i,
    );
    expect(within(statusStrip).getByRole('button', { name: /cancel scan/i })).toBeEnabled();

    const refreshingButton = screen.getByRole('button', { name: /refreshing…/i });
    expect(refreshingButton).not.toBeDisabled();
    expect(refreshingButton).toHaveAttribute('aria-disabled', 'true');
    expect(refreshingButton).toHaveAttribute('aria-busy', 'true');
    expect(refreshingButton).toHaveFocus();
    await user.click(refreshingButton);
    expect(discoverCount).toBe(1);

    // Complete the job and deliver the realtime discovery_job_updated event to trigger in-place snapshot load.
    includeFreshSnapshot = true;
    currentJob = {
      ...currentJob!,
      status: 'completed',
      snapshot_id: freshSnapshotId,
      tables_discovered: 1,
      suggestions_registered: 2,
      finished_at: new Date().toISOString(),
    };
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000777',
          seq: 9777,
          occurred_at: new Date().toISOString(),
          kind: 'discovery_job_updated',
          screen: 'connections',
          actor_id: '00000000-0000-4000-8001-000000000002',
          actor_username: 'riley.operator',
          actor_role: 'operator',
          resource_kind: 'discovery_job',
          resource_id: freshJobId,
          parent_id: CONN_CLINICAL,
          summary: 'Discovery job completed',
          affected_user_ids: null,
          severity: 'success',
        },
      });
    });

    expect(await screen.findByRole('heading', { name: 'dbo.FreshAdmissions' })).toBeInTheDocument();
    expect(screen.getByLabelText(/^snapshot$/i)).toHaveValue(freshSnapshotId);
    expect(
      within(screen.getByTestId('catalog-discovery-status-strip')).getByRole('status'),
    ).toHaveTextContent(
      /last scan completed by worker-01 · 1 table discovered · 2 classification suggestions ready/i,
    );
  });

  it('cancels an active inline discovery scan and allows restarting via Scan Again', async () => {
    const user = userEvent.setup();
    const activeJobId = '00000000-0000-4000-8019-000000000801';
    let cancelCalls = 0;
    let currentJob: DiscoveryJob = {
      id: activeJobId,
      connection_id: CONN_CLINICAL,
      status: 'leased',
      trigger_source: 'manual',
      requested_by: '00000000-0000-4000-8001-000000000002',
      lease_owner: 'worker-02',
      lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      snapshot_id: null,
      tables_discovered: 0,
      suggestions_registered: 0,
      error_detail: null,
      created_at: new Date().toISOString(),
      started_at: new Date().toISOString(),
      finished_at: null,
    };

    server.use(
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json([currentJob]),
      ),
      http.post(
        `${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs/${activeJobId}/cancel`,
        () => {
          cancelCalls += 1;
          currentJob = {
            ...currentJob,
            status: 'cancelled',
            lease_expires_at: null,
            finished_at: new Date().toISOString(),
          };
          return HttpResponse.json(currentJob);
        },
      ),
    );

    renderAppAs('riley.operator', 'catalog');
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    const statusStrip = await screen.findByTestId('catalog-discovery-status-strip');
    await user.click(within(statusStrip).getByRole('button', { name: /cancel scan/i }));

    await waitFor(() => {
      expect(cancelCalls).toBe(1);
    });
    expect(await within(statusStrip).findByText(/discovery scan cancelled\./i)).toBeInTheDocument();
    expect(within(statusStrip).getByRole('button', { name: /scan again/i })).toBeEnabled();
  });

  it('shows failure alert with Retry Scan and worker timeout state when discovery fails or stalls', async () => {
    const user = userEvent.setup();
    let discoverCount = 0;
    let currentJob: DiscoveryJob = {
      id: '00000000-0000-4000-8019-000000000802',
      connection_id: CONN_CLINICAL,
      status: 'failed',
      trigger_source: 'manual',
      requested_by: '00000000-0000-4000-8001-000000000002',
      lease_owner: 'worker-01',
      lease_expires_at: null,
      snapshot_id: null,
      tables_discovered: 0,
      suggestions_registered: 0,
      error_detail: 'backup header checksum mismatch',
      created_at: new Date().toISOString(),
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
    };

    server.use(
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json([currentJob]),
      ),
      http.post(`${API_BASE}/connections/${CONN_CLINICAL}/discover`, () => {
        discoverCount += 1;
        currentJob = {
          ...currentJob,
          id: '00000000-0000-4000-8019-000000000803',
          status: 'pending',
          lease_owner: null,
          error_detail: null,
          // Created 30s ago so the pending worker-timeout warning triggers immediately.
          created_at: new Date(Date.now() - 30_000).toISOString(),
          started_at: null,
          finished_at: null,
        };
        return HttpResponse.json(currentJob, { status: 202 });
      }),
    );

    renderAppAs('riley.operator', 'catalog');
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    const statusStrip = await screen.findByTestId('catalog-discovery-status-strip');
    expect(within(statusStrip).getByRole('alert')).toHaveTextContent(
      /discovery scan failed:\s*backup header checksum mismatch/i,
    );

    await user.click(within(statusStrip).getByRole('button', { name: /retry scan/i }));
    await waitFor(() => {
      expect(discoverCount).toBe(1);
    });

    expect(await within(statusStrip).findByRole('status')).toHaveTextContent(
      /no active unbak-worker has picked up this scan yet/i,
    );
    const queuedBtn = screen.getByRole('button', { name: /queued \(no worker\)/i });
    expect(queuedBtn).toHaveAttribute('aria-disabled', 'true');
    expect(queuedBtn).toHaveAccessibleDescription(
      /scan is queued waiting for an active unbak-worker/i,
    );
  });

  it('ignores auto-selection when the operator switches connections while a scan runs', async () => {
    const user = userEvent.setup();
    const staleJobId = '00000000-0000-4000-8019-000000000804';
    const staleSnapshotId = '00000000-0000-4000-8004-000000000804';
    let clinicalJob: DiscoveryJob | null = null;

    server.use(
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json(clinicalJob ? [clinicalJob] : []),
      ),
      http.post(`${API_BASE}/connections/${CONN_CLINICAL}/discover`, () => {
        clinicalJob = {
          id: staleJobId,
          connection_id: CONN_CLINICAL,
          status: 'leased',
          trigger_source: 'manual',
          requested_by: '00000000-0000-4000-8001-000000000002',
          lease_owner: 'worker-01',
          lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
          snapshot_id: null,
          tables_discovered: 0,
          suggestions_registered: 0,
          error_detail: null,
          created_at: new Date().toISOString(),
          started_at: new Date().toISOString(),
          finished_at: null,
        };
        return HttpResponse.json(clinicalJob, { status: 202 });
      }),
    );

    renderAppAs('riley.operator', 'catalog');
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /refresh source schema/i }));
    await screen.findByTestId('catalog-discovery-status-strip');

    // Switch connection to claims-postgres while the clinical scan is running.
    const connSelect = screen.getByLabelText(/^connection$/i);
    await user.selectOptions(connSelect, CONN_CLAIMS);
    expect(await screen.findByRole('heading', { name: 'public.claims' })).toBeInTheDocument();

    // Mark the previous connection's job completed; the active view must stay on claims-postgres.
    clinicalJob = {
      ...clinicalJob!,
      status: 'completed',
      snapshot_id: staleSnapshotId,
      tables_discovered: 2,
      finished_at: new Date().toISOString(),
    };

    await waitFor(() => {
      expect(screen.getByLabelText(/^connection$/i)).toHaveValue(CONN_CLAIMS);
    });
    expect(screen.getByRole('heading', { name: 'public.claims' })).toBeInTheDocument();
  });

  it('disables Refresh Source Schema with explanatory reasons for sample connections, read-only roles, and empty deployments', async () => {
    // 1. Read-only role (pat.viewer)
    const { unmount: unmountViewer } = renderAppAs('pat.viewer', 'catalog');
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
    const viewerRefreshBtn = screen.getByRole('button', { name: /refresh source schema/i });
    expect(viewerRefreshBtn).toHaveAttribute('aria-disabled', 'true');
    expect(viewerRefreshBtn).toHaveAccessibleDescription(
      /refreshing source schemas requires the operator or admin role/i,
    );
    unmountViewer();

    // 2. Sample connection (is_sample: true) even for an operator
    server.use(
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([
          {
            id: CONN_CLINICAL,
            name: 'sample-clinical',
            kind: 'mssql-bak',
            config: { bucket: 'sample://' },
            secret_id: null,
            is_sample: true,
            created_at: '2026-12-01T00:00:00Z',
            latest_snapshot_id: SNAP_CLINICAL_FULL,
          },
        ]),
      ),
    );
    const { unmount: unmountSample } = renderAppAs('riley.operator', 'catalog');
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
    const sampleRefreshBtn = screen.getByRole('button', { name: /refresh source schema/i });
    expect(sampleRefreshBtn).toHaveAttribute('aria-disabled', 'true');
    expect(sampleRefreshBtn).toHaveAccessibleDescription(
      /sample dataset snapshots are pre-populated locally and do not run worker discovery/i,
    );
    unmountSample();

    // 3. No connections selected
    server.use(http.get(`${API_BASE}/connections`, () => HttpResponse.json([])));
    renderAppAs('riley.operator', 'catalog');
    expect(
      await screen.findByRole('heading', { name: /no snapshot selected/i }),
    ).toBeInTheDocument();
    const noConnRefreshBtn = screen.getByRole('button', { name: /refresh source schema/i });
    expect(noConnRefreshBtn).toHaveAttribute('aria-disabled', 'true');
    expect(noConnRefreshBtn).toHaveAccessibleDescription(
      /select a source connection before refreshing its schema/i,
    );
  });

  it('renders Refresh Source Schema as the primary CTA in SchemaChangesPanel no-snapshots empty state and triggers discovery inline', async () => {
    const user = userEvent.setup();
    let discoverCount = 0;

    server.use(
      http.get(`${API_BASE}/connections/:id/snapshots`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, () => HttpResponse.json([])),
      http.post(`${API_BASE}/connections/${CONN_CLINICAL}/discover`, () => {
        discoverCount += 1;
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8019-000000000805',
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
            created_at: new Date().toISOString(),
            started_at: null,
            finished_at: null,
          },
          { status: 202 },
        );
      }),
    );

    renderAppAs('riley.operator', 'catalog');
    expect(
      await screen.findByRole('heading', { name: /no snapshot selected/i }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /schema changes/i }));
    const changesPanel = screen.getByRole('tabpanel', { name: /schema changes/i });

    const inlineRefreshBtn = await within(changesPanel).findByRole('button', {
      name: /refresh source schema/i,
    });
    expect(
      within(changesPanel).queryByRole('button', { name: /go to connections & snapshots/i }),
    ).not.toBeInTheDocument();

    await user.click(inlineRefreshBtn);
    await waitFor(() => {
      expect(discoverCount).toBe(1);
    });
  });

  it('traps Tab and Shift+Tab inside the filter dialog and closes on outside focusin', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    const filtersButton = screen.getByRole('button', { name: /^filters$/i });
    await user.click(filtersButton);

    const popover = screen.getByRole('dialog', { name: /filter columns/i });
    const facetSearch = within(popover).getByLabelText(/search filters/i);
    const doneButton = within(popover).getByRole('button', { name: /^done$/i });
    const clearAllButton = within(popover).getByRole('button', { name: /^clear all$/i });
    expect(facetSearch).toHaveFocus();
    expect(clearAllButton).toBeDisabled();

    // Shift+Tab from the first focusable control wraps to the last focusable control (Done).
    await user.tab({ shift: true });
    expect(doneButton).toHaveFocus();

    // Tab from the last focusable control wraps back to Search filters.
    await user.tab();
    expect(facetSearch).toHaveFocus();

    // Enable Clear all by selecting a facet, then narrow search to zero checkboxes so the
    // focusable element list shrinks dynamically.
    const classificationGroup = within(popover).getByRole('group', { name: /^classification$/i });
    await user.click(within(classificationGroup).getByLabelText(/direct phi/i));
    expect(clearAllButton).toBeEnabled();

    await user.type(facetSearch, 'zzz-no-match');
    expect(facetSearch).toHaveFocus();

    const optionsRegion = within(popover).getByRole('region', { name: /filter options/i });
    await user.tab();
    expect(optionsRegion).toHaveFocus();
    await user.tab();
    expect(clearAllButton).toHaveFocus();
    await user.tab();
    expect(doneButton).toHaveFocus();
    await user.tab();
    expect(facetSearch).toHaveFocus();

    // Moving focus programmatically outside the popover and trigger closes the dialog without
    // stealing focus back to the Filters button.
    const columnFilterInput = screen.getByLabelText(/filter columns by name, type, or label/i);
    act(() => {
      columnFilterInput.focus();
    });
    expect(screen.queryByRole('dialog', { name: /filter columns/i })).not.toBeInTheDocument();
    expect(columnFilterInput).toHaveFocus();
  });

  it('announces zero-match filter searches via a persistent debounced role="status" region', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^filters$/i }));
    const popover = screen.getByRole('dialog', { name: /filter columns/i });

    // Live region is mounted while the popover is open even before an empty state occurs.
    const statusRegion = within(popover).getByRole('status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
    expect(statusRegion).toHaveTextContent('');

    const facetSearch = within(popover).getByLabelText(/search filters/i);
    await user.type(facetSearch, 'zzz-no-match');
    expect(statusRegion).toHaveTextContent(/no filters match/i);

    await waitFor(
      () => {
        expect(statusRegion).toHaveTextContent('No filters match “zzz-no-match”.');
      },
      { timeout: FILTER_ANNOUNCE_DEBOUNCE_MS + 1000 },
    );

    await user.clear(facetSearch);
    expect(statusRegion).toHaveTextContent('');
  });

  it('restores focus to CatalogDiscoveryStatusStrip when pendingTimedOut swaps Refresh Source Schema to Queued (no worker)', async () => {
    const user = userEvent.setup();
    let resolveDiscover!: () => void;
    const discoverGate = new Promise<void>((resolve) => {
      resolveDiscover = resolve;
    });
    let currentJob: DiscoveryJob | null = null;

    server.use(
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json(currentJob ? [currentJob] : []),
      ),
      http.post(`${API_BASE}/connections/${CONN_CLINICAL}/discover`, async () => {
        await discoverGate;
        currentJob = {
          id: '00000000-0000-4000-8019-000000000810',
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
          created_at: new Date(Date.now() - 30_000).toISOString(),
          started_at: null,
          finished_at: null,
        };
        return HttpResponse.json(currentJob, { status: 202 });
      }),
    );

    renderAppAs('riley.operator', 'catalog');
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    const refreshButton = screen.getByRole('button', { name: /refresh source schema/i });
    await user.click(refreshButton);

    // While the mutation is pending, the button retains focus via aria-disabled="true".
    const refreshingButton = await screen.findByRole('button', { name: /refreshing…/i });
    expect(refreshingButton).toHaveFocus();
    expect(refreshingButton).toHaveAttribute('aria-disabled', 'true');

    // Resolve with a timed-out pending job so Refresh Source Schema swaps to native disabled Queued (no worker).
    resolveDiscover();

    const queuedBtn = await screen.findByRole('button', { name: /queued \(no worker\)/i });
    expect(queuedBtn).toHaveAttribute('aria-disabled', 'true');
    const statusStrip = await screen.findByTestId('catalog-discovery-status-strip');
    await waitFor(() => {
      expect(statusStrip).toHaveFocus();
    });
  });

  it('preserves pending focus and restores focus when Retry Scan and Retry error banners unmount', async () => {
    const user = userEvent.setup();
    let discoverAttempts = 0;
    let resolveSecondDiscover!: () => void;
    const secondDiscoverGate = new Promise<void>((resolve) => {
      resolveSecondDiscover = resolve;
    });

    server.use(
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json([]),
      ),
      http.post(`${API_BASE}/connections/${CONN_CLINICAL}/discover`, async () => {
        discoverAttempts += 1;
        if (discoverAttempts === 1) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'worker queue temporarily unavailable' } },
            { status: 500 },
          );
        }
        await secondDiscoverGate;
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8019-000000000811',
            connection_id: CONN_CLINICAL,
            status: 'leased',
            trigger_source: 'manual',
            requested_by: '00000000-0000-4000-8001-000000000002',
            lease_owner: 'worker-01',
            lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
            snapshot_id: null,
            tables_discovered: 0,
            suggestions_registered: 0,
            error_detail: null,
            created_at: new Date().toISOString(),
            started_at: new Date().toISOString(),
            finished_at: null,
          },
          { status: 202 },
        );
      }),
    );

    const { unmount } = renderAppAs('riley.operator', 'catalog');
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    // 1. Trigger error banner: clicking Retry Scan unmounts the banner while Refresh Source Schema
    // is aria-disabled="true", so focus restores safely to #main-content instead of document.body.
    await user.click(screen.getByRole('button', { name: /refresh source schema/i }));
    const triggerAlert = await screen.findByRole('alert');
    expect(triggerAlert).toHaveTextContent(/worker queue temporarily unavailable/i);

    const retryScanBtn = within(triggerAlert).getByRole('button', { name: /retry scan/i });
    await user.click(retryScanBtn);

    await waitFor(() => {
      expect(screen.queryByText(/worker queue temporarily unavailable/i)).not.toBeInTheDocument();
    });
    expect(document.getElementById('main-content')).toHaveFocus();
    resolveSecondDiscover();
    unmount();
  });

  it('restores focus to Refresh Source Schema when discovery status Retry unmounts the error banner', async () => {
    const user = userEvent.setup();
    let shouldFailJobs = true;
    let refetchCalls = 0;

    server.use(
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () => {
        if (shouldFailJobs) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'discovery status backend offline' } },
            { status: 500 },
          );
        }
        refetchCalls += 1;
        return HttpResponse.json([]);
      }),
    );

    renderAppAs('riley.operator', 'catalog');
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    const jobsAlert = await screen.findByRole('alert');
    expect(jobsAlert).toHaveTextContent(/discovery status backend offline/i);

    shouldFailJobs = false;
    const retryBtn = within(jobsAlert).getByRole('button', { name: /^retry$/i });
    await user.click(retryBtn);

    await waitFor(() => {
      expect(refetchCalls).toBe(1);
    });
    await waitFor(() => {
      expect(screen.queryByText(/discovery status backend offline/i)).not.toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: /refresh source schema/i })).toHaveFocus();
  });

  it('adopts an active external discovery scan, auto-loads the completed snapshot with status strip, and preserves column filters', async () => {
    const user = userEvent.setup();
    const externalJobId = '00000000-0000-4000-8019-000000000811';
    const freshSnapshotId = '00000000-0000-4000-8004-000000000811';
    let includeFreshSnapshot = false;
    let currentJob: DiscoveryJob = {
      id: externalJobId,
      connection_id: CONN_CLINICAL,
      status: 'leased',
      trigger_source: 'scheduler',
      requested_by: '00000000-0000-4000-8001-000000000002',
      lease_owner: 'worker-01',
      lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      snapshot_id: null,
      tables_discovered: 0,
      suggestions_registered: 0,
      error_detail: null,
      created_at: new Date().toISOString(),
      started_at: new Date().toISOString(),
      finished_at: null,
    };

    server.use(
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json([currentJob]),
      ),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () => {
        const base = [
          {
            id: SNAP_CLINICAL_FULL,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'full-2026-12-01.bak',
            database_name: 'ClinicalDB',
            discovered_at: '2026-12-01T02:00:00Z',
          },
        ];
        return HttpResponse.json(
          includeFreshSnapshot
            ? [
                {
                  id: freshSnapshotId,
                  connection_id: CONN_CLINICAL,
                  snapshot_key: 'external-2026-12-26.bak',
                  database_name: 'ClinicalDB',
                  discovered_at: '2026-12-26T04:00:00Z',
                },
                ...base,
              ]
            : base,
        );
      }),
      http.get(`${API_BASE}/snapshots/${freshSnapshotId}/catalog`, () =>
        HttpResponse.json({
          snapshot: {
            id: freshSnapshotId,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'external-2026-12-26.bak',
            database_name: 'ClinicalDB',
            discovered_at: '2026-12-26T04:00:00Z',
          },
          tables: [
            {
              id: '00000000-0000-4000-8005-000000000811',
              schema_name: 'dbo',
              table_name: 'ExternalDischarges',
              description: 'Externally discovered discharges table',
              row_count_estimate: 120,
              primary_key: ['discharge_id'],
              foreign_keys: [],
              columns: [
                {
                  id: '00000000-0000-4000-8006-000000000811',
                  name: 'discharge_id',
                  ordinal: 1,
                  logical_type: 'int64',
                  native_type: 'bigint',
                  nullable: false,
                  is_primary_key: true,
                  classification_label: 'public',
                  description: null,
                  unsupported_reason: null,
                },
              ],
            },
          ],
        }),
      ),
    );

    renderAppAs('alex.steward', 'catalog');
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    // Active external scan is shown immediately.
    const statusStrip = await screen.findByTestId('catalog-discovery-status-strip');
    expect(within(statusStrip).getByRole('status')).toHaveTextContent(
      /scanning source via worker-01/i,
    );

    // Apply a column filter before the external scan completes.
    await user.type(screen.getByLabelText(/filter columns by name, type, or label/i), 'discharge');
    expect(screen.getByLabelText(/filter columns by name, type, or label/i)).toHaveValue(
      'discharge',
    );

    // Complete the external scan and emit realtime update.
    includeFreshSnapshot = true;
    currentJob = {
      ...currentJob,
      status: 'completed',
      snapshot_id: freshSnapshotId,
      tables_discovered: 1,
      suggestions_registered: 3,
      finished_at: new Date().toISOString(),
    };
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000811',
          seq: 9811,
          occurred_at: new Date().toISOString(),
          kind: 'discovery_job_updated',
          screen: 'connections',
          actor_id: '00000000-0000-4000-8001-000000000002',
          actor_username: 'riley.operator',
          actor_role: 'operator',
          resource_kind: 'discovery_job',
          resource_id: externalJobId,
          parent_id: CONN_CLINICAL,
          summary: 'External discovery job completed',
          affected_user_ids: null,
          severity: 'success',
        },
      });
    });

    expect(
      await screen.findByRole('heading', { name: 'dbo.ExternalDischarges' }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(/^snapshot$/i)).toHaveValue(freshSnapshotId);
    expect(
      within(screen.getByTestId('catalog-discovery-status-strip')).getByRole('status'),
    ).toHaveTextContent(
      /last scan completed by worker-01 · 1 table discovered · 3 classification suggestions ready/i,
    );
    expect(screen.getByLabelText(/filter columns by name, type, or label/i)).toHaveValue(
      'discharge',
    );
  });

  it('shows Discovery scan cancelled when an adopted external scan is cancelled remotely', async () => {
    const externalJobId = '00000000-0000-4000-8019-000000000812';
    let currentJob: DiscoveryJob = {
      id: externalJobId,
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
      created_at: new Date().toISOString(),
      started_at: null,
      finished_at: null,
    };

    server.use(
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json([currentJob]),
      ),
    );

    renderAppAs('alex.steward', 'catalog');
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    const statusStrip = await screen.findByTestId('catalog-discovery-status-strip');
    expect(within(statusStrip).getByRole('status')).toHaveTextContent(/discovery scan queued/i);

    // Cancel the scan externally and broadcast the update.
    currentJob = {
      ...currentJob,
      status: 'cancelled',
      finished_at: new Date().toISOString(),
    };
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000812',
          seq: 9812,
          occurred_at: new Date().toISOString(),
          kind: 'discovery_job_updated',
          screen: 'connections',
          actor_id: '00000000-0000-4000-8001-000000000002',
          actor_username: 'riley.operator',
          actor_role: 'operator',
          resource_kind: 'discovery_job',
          resource_id: externalJobId,
          parent_id: CONN_CLINICAL,
          summary: 'External discovery job cancelled',
          affected_user_ids: null,
          severity: 'info',
        },
      });
    });

    expect(
      await within(screen.getByTestId('catalog-discovery-status-strip')).findByText(
        /discovery scan cancelled\./i,
      ),
    ).toBeInTheDocument();
  });

  it('keeps discovery status strip and discovery query error visible when snapshotsQuery fails', async () => {
    const activeJob: DiscoveryJob = {
      id: '00000000-0000-4000-8019-000000000813',
      connection_id: CONN_CLINICAL,
      status: 'leased',
      trigger_source: 'manual',
      requested_by: '00000000-0000-4000-8001-000000000002',
      lease_owner: 'worker-03',
      lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      snapshot_id: null,
      tables_discovered: 0,
      suggestions_registered: 0,
      error_detail: null,
      created_at: new Date().toISOString(),
      started_at: new Date().toISOString(),
      finished_at: null,
    };

    server.use(
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () =>
        HttpResponse.json({ message: 'snapshot store unavailable' }, { status: 500 }),
      ),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json([activeJob]),
      ),
    );

    const { unmount } = renderAppAs('riley.operator', 'catalog');
    const statusStrip = await screen.findByTestId('catalog-discovery-status-strip');
    expect(within(statusStrip).getByRole('status')).toHaveTextContent(
      /scanning source via worker-03/i,
    );
    unmount();

    // When both snapshots and discovery-jobs fail, the discovery error alert still renders.
    server.use(
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () =>
        HttpResponse.json({ error: 'snapshot store unavailable' }, { status: 500 }),
      ),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json({ error: 'discovery queue unreachable' }, { status: 500 }),
      ),
    );

    renderAppAs('riley.operator', 'catalog');
    const discoveryError = await screen.findByText(/unable to check discovery scan status:/i);
    const discoveryAlert = discoveryError.closest('[role="alert"]');
    expect(discoveryAlert).not.toBeNull();
    expect(
      within(discoveryAlert as HTMLElement).getByRole('button', { name: /^retry$/i }),
    ).toBeEnabled();
  });

  it('does not adopt historical completed jobs on initial mount and ignores old connection external scan completion after switching connections', async () => {
    const user = userEvent.setup();
    const historicalSnapshotId = '00000000-0000-4000-8004-000000000814';
    const historicalJob: DiscoveryJob = {
      id: '00000000-0000-4000-8019-000000000814',
      connection_id: CONN_CLINICAL,
      status: 'completed',
      trigger_source: 'manual',
      requested_by: '00000000-0000-4000-8001-000000000002',
      lease_owner: 'worker-01',
      lease_expires_at: null,
      snapshot_id: historicalSnapshotId,
      tables_discovered: 4,
      suggestions_registered: 2,
      error_detail: null,
      created_at: '2026-12-01T00:00:00Z',
      started_at: '2026-12-01T00:00:01Z',
      finished_at: '2026-12-01T00:00:10Z',
    };

    server.use(
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json([historicalJob]),
      ),
    );

    const { unmount } = renderAppAs('alex.steward', 'catalog');
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
    expect(screen.queryByTestId('catalog-discovery-status-strip')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/^snapshot$/i)).not.toHaveValue(historicalSnapshotId);
    unmount();

    // Switching connections while an external scan is active ignores the old connection's completion.
    let clinicalJob: DiscoveryJob = {
      id: '00000000-0000-4000-8019-000000000815',
      connection_id: CONN_CLINICAL,
      status: 'leased',
      trigger_source: 'scheduler',
      requested_by: '00000000-0000-4000-8001-000000000002',
      lease_owner: 'worker-01',
      lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      snapshot_id: null,
      tables_discovered: 0,
      suggestions_registered: 0,
      error_detail: null,
      created_at: new Date().toISOString(),
      started_at: new Date().toISOString(),
      finished_at: null,
    };

    server.use(
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json([clinicalJob]),
      ),
    );

    renderAppAs('alex.steward', 'catalog');
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
    await screen.findByTestId('catalog-discovery-status-strip');

    await user.selectOptions(screen.getByLabelText(/^connection$/i), CONN_CLAIMS);
    expect(await screen.findByRole('heading', { name: 'public.claims' })).toBeInTheDocument();

    clinicalJob = {
      ...clinicalJob,
      status: 'completed',
      snapshot_id: '00000000-0000-4000-8004-000000000815',
      tables_discovered: 2,
      finished_at: new Date().toISOString(),
    };
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000815',
          seq: 9815,
          occurred_at: new Date().toISOString(),
          kind: 'discovery_job_updated',
          screen: 'connections',
          actor_id: '00000000-0000-4000-8001-000000000002',
          actor_username: 'riley.operator',
          actor_role: 'operator',
          resource_kind: 'discovery_job',
          resource_id: clinicalJob.id,
          parent_id: CONN_CLINICAL,
          summary: 'External discovery job completed',
          affected_user_ids: null,
          severity: 'success',
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByLabelText(/^connection$/i)).toHaveValue(CONN_CLAIMS);
    });
    expect(screen.getByRole('heading', { name: 'public.claims' })).toBeInTheDocument();
  });

  it('restores focus to Refresh Source Schema on scan completion and updates completed timestamp every 30s without re-rendering panels', async () => {
    const startMs = Date.parse('2026-12-26T12:10:00.000Z');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(startMs);

    const user = userEvent.setup();
    const jobId = '00000000-0000-4000-8019-000000000950';
    let currentJob: DiscoveryJob | null = null;

    server.use(
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json(currentJob ? [currentJob] : []),
      ),
      http.post(`${API_BASE}/connections/${CONN_CLINICAL}/discover`, () => {
        currentJob = {
          id: jobId,
          connection_id: CONN_CLINICAL,
          status: 'leased',
          trigger_source: 'manual',
          requested_by: '00000000-0000-4000-8001-000000000002',
          lease_owner: 'worker-01',
          lease_expires_at: new Date(startMs + 60_000).toISOString(),
          snapshot_id: null,
          tables_discovered: 0,
          suggestions_registered: 0,
          error_detail: null,
          created_at: new Date(startMs).toISOString(),
          started_at: new Date(startMs).toISOString(),
          finished_at: null,
        };
        return HttpResponse.json(currentJob, { status: 202 });
      }),
    );

    const sidebarRenderSpy = vi.spyOn(catalogSchemaSidebar, 'CatalogSchemaSidebar');
    const columnPanelRenderSpy = vi.spyOn(catalogColumnPanel, 'CatalogColumnPanel');

    renderAppAs('riley.operator', 'catalog');
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /refresh source schema/i }));
    const statusStrip = await screen.findByTestId('catalog-discovery-status-strip');
    const cancelButton = within(statusStrip).getByRole('button', { name: /cancel scan/i });
    cancelButton.focus();
    expect(cancelButton).toHaveFocus();

    // Complete the tracked scan while focus is on Cancel Scan inside the status strip.
    currentJob = {
      ...currentJob!,
      status: 'completed',
      snapshot_id: null,
      tables_discovered: 2,
      suggestions_registered: 3,
      finished_at: new Date(startMs).toISOString(),
    };
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000951',
          seq: 9951,
          occurred_at: new Date(startMs).toISOString(),
          kind: 'discovery_job_updated',
          screen: 'connections',
          actor_id: '00000000-0000-4000-8001-000000000002',
          actor_username: 'riley.operator',
          actor_role: 'operator',
          resource_kind: 'discovery_job',
          resource_id: jobId,
          parent_id: CONN_CLINICAL,
          summary: 'Discovery job completed',
          affected_user_ids: null,
          severity: 'success',
        },
      });
    });

    await waitFor(() => {
      expect(within(statusStrip).getByRole('status')).toHaveTextContent(
        /last scan completed by worker-01/i,
      );
    });

    // Focus must restore to the extracted Refresh Source Schema button via forwarded refreshButtonRef.
    const refreshButton = screen.getByRole('button', { name: /refresh source schema/i });
    expect(refreshButton).toBeEnabled();
    expect(refreshButton).toHaveFocus();

    // Completed timestamp updates every 30s without re-rendering sidebar or column panel.
    sidebarRenderSpy.mockClear();
    columnPanelRenderSpy.mockClear();

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(within(statusStrip).getByText('30s ago')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(within(statusStrip).getByText('1m ago')).toBeInTheDocument();
    expect(sidebarRenderSpy).toHaveBeenCalledTimes(0);
    expect(columnPanelRenderSpy).toHaveBeenCalledTimes(0);
  });
});
