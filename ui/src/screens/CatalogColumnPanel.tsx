import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { flexRender, useTable, type HeaderGroup, type Row } from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import { AlertCircle, RefreshCw, Search } from 'lucide-react';
import type { CatalogTable } from '../api/types';
import { Checkbox, OutlinedButton, TextInput } from '../components/FormControls';
import { LoadingStatus } from '../components/LiveStatusRegion';
import type { CatalogEmptyContext } from '../components/SchemaChangesPanel';
import { ScrollableRegion } from '../components/ScrollableRegion';
import type { SnapshotSelection } from '../components/SnapshotPicker';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { formatNumber } from '../lib/format';
import { formatClassificationLabel } from '../lib/presentation';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { observeElementRectWithFallback } from '../lib/virtualizer';
import {
  buildCatalogTableColumns,
  CATALOG_TABLE_FEATURES,
  PopoverResetKeyContext,
  ScrollContainerRefContext,
  type CatalogColumnRow,
  type CatalogTableFeatures,
} from './catalogColumnDefs';

/** Track width of the sticky `name` column (`210px` in `grid-cols-[56px_210px_...]`). */
const STICKY_NAME_COLUMN_WIDTH_PX = 210;
/** Left bleed applied to sticky `name` cells via `-ml-3` (`0.75rem` = `12px`). */
const STICKY_NAME_COLUMN_LEFT_BLEED_PX = 12;
/** Extra horizontal clearance for the 1px divider and `:focus-visible` outline + offset (up to 6px at >=1920px). */
const STICKY_COLUMN_FOCUS_BUFFER_PX = 10;
/** Total `scroll-padding-left` offset (`232px`) keeping focused controls clear of the sticky `name` column. */
const STICKY_NAME_COLUMN_SCROLL_PADDING_LEFT_PX =
  STICKY_NAME_COLUMN_WIDTH_PX + STICKY_NAME_COLUMN_LEFT_BLEED_PX + STICKY_COLUMN_FOCUS_BUFFER_PX;

interface CatalogVirtualizedGridProps {
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  allTablesMode: boolean;
  headerGroup: HeaderGroup<CatalogTableFeatures, CatalogColumnRow> | undefined;
  columnCount: number;
  rows: readonly Row<CatalogTableFeatures, CatalogColumnRow>[];
  isLoading: boolean;
  error: unknown;
  isRetrying: boolean;
  onRetry?: () => void;
  hasActiveFilter: boolean;
  onClearFilter: () => void;
  snapshotId: string | null;
  tableCount: number;
  emptyContext: CatalogEmptyContext;
  canManageConnections: boolean;
}

function CatalogVirtualizedGrid({
  scrollContainerRef,
  allTablesMode,
  headerGroup,
  columnCount,
  rows,
  isLoading,
  error,
  isRetrying,
  onRetry,
  hasActiveFilter,
  onClearFilter,
  snapshotId,
  tableCount,
  emptyContext,
  canManageConnections,
}: CatalogVirtualizedGridProps) {
  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 52,
    overscan: 8,
    initialRect: { width: 1080, height: 520 },
    observeElementRect: observeElementRectWithFallback,
  });

  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();

  return (
    <ScrollableRegion
      ref={scrollContainerRef}
      axis="both"
      data-testid="virtualized-column-grid"
      ariaLabel="Virtualized column catalog grid"
      scrollPaddingLeft={STICKY_NAME_COLUMN_SCROLL_PADDING_LEFT_PX}
      className="h-[460px] sm:h-[520px] min-[1800px]:h-[640px] scroll-pt-14"
    >
      <div
        role="table"
        aria-labelledby="column-grid-heading"
        aria-rowcount={rows.length > 0 ? rows.length + 1 : 2}
        aria-colcount={columnCount}
        className={allTablesMode ? 'min-w-[1100px]' : 'min-w-[1040px]'}
      >
        {/* Sticky header */}
        <div role="rowgroup" className="sticky top-0 z-10">
          <div
            role="row"
            aria-rowindex={1}
            className={`grid ${
              allTablesMode
                ? 'grid-cols-[180px_200px_190px_72px_145px_1fr_140px]'
                : 'grid-cols-[56px_210px_200px_72px_145px_1fr_140px]'
            } items-center border-b border-slate-200 bg-slate-50 px-4 py-2 text-left text-[11px] font-semibold uppercase tracking-wider text-slate-500`}
          >
            {headerGroup?.headers.map((header, colIndex) => {
              const isStickyColumn = allTablesMode
                ? header.column.id === 'tableRef'
                : header.column.id === 'name';
              const isAfterStickyColumn = allTablesMode
                ? header.column.id === 'name'
                : header.column.id === 'types';
              return (
                <div
                  key={header.id}
                  role="columnheader"
                  aria-colindex={colIndex + 1}
                  className={
                    isStickyColumn
                      ? 'sticky left-0 z-20 -my-2 -ml-3 py-2 pl-3 pr-2 bg-slate-50 shadow-[1px_0_0_0_var(--md-divider)]'
                      : isAfterStickyColumn
                        ? 'pl-3 pr-2'
                        : undefined
                  }
                >
                  {flexRender(header.column.columnDef.header, header.getContext())}
                </div>
              );
            })}
          </div>
        </div>

        {isLoading ? (
          <div role="rowgroup">
            <div role="row" aria-rowindex={2}>
              <div
                role="cell"
                aria-colindex={1}
                aria-colspan={columnCount}
                className="px-5 py-8 text-sm text-slate-500"
              >
                <LoadingStatus>Loading columns…</LoadingStatus>
              </div>
            </div>
          </div>
        ) : error ? (
          <div role="rowgroup">
            <div role="row" aria-rowindex={2}>
              <div role="cell" aria-colindex={1} aria-colspan={columnCount} className="p-4">
                <div
                  role="alert"
                  className="sticky left-4 inline-flex flex-wrap items-center gap-4 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3"
                >
                  <div className="flex items-center gap-2.5 min-w-0 text-xs text-rose-900">
                    <AlertCircle className="h-4 w-4 text-rose-600 shrink-0" aria-hidden="true" />
                    <span className="font-medium">
                      Unable to display columns because the catalog failed to load.
                    </span>
                  </div>
                  {onRetry && (
                    <OutlinedButton
                      tone="danger"
                      aria-disabled={isRetrying}
                      aria-busy={isRetrying}
                      onClick={() => {
                        if (isRetrying) return;
                        onRetry();
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium shrink-0 transition-colors"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${isRetrying ? 'animate-spin' : ''}`}
                        aria-hidden="true"
                      />
                      <span>{isRetrying ? 'Retrying…' : 'Retry'}</span>
                    </OutlinedButton>
                  )}
                </div>
              </div>
            </div>
          </div>
        ) : !snapshotId ? (
          <div role="rowgroup">
            <div role="row" aria-rowindex={2}>
              <div
                role="cell"
                aria-colindex={1}
                aria-colspan={columnCount}
                className="px-5 py-8 text-sm text-slate-500"
              >
                {emptyContext.kind === 'loading' ? (
                  <LoadingStatus>Loading columns…</LoadingStatus>
                ) : emptyContext.kind === 'error' ? (
                  'Catalog data is unavailable right now. Use Retry above to reload connections or snapshots.'
                ) : emptyContext.kind === 'no-connections' ? (
                  canManageConnections ? (
                    'Register a source connection and discover a snapshot to inspect tables and columns.'
                  ) : (
                    'Tables and columns appear once a source connection is registered and a snapshot is discovered.'
                  )
                ) : emptyContext.kind === 'no-snapshots' ? (
                  canManageConnections ? (
                    'Discover a snapshot for this connection to inspect tables and columns.'
                  ) : (
                    'Tables and columns appear once a snapshot is discovered for this connection.'
                  )
                ) : (
                  'Select a snapshot to inspect its tables and columns.'
                )}
              </div>
            </div>
          </div>
        ) : tableCount === 0 ? (
          <div role="rowgroup">
            <div role="row" aria-rowindex={2}>
              <div
                role="cell"
                aria-colindex={1}
                aria-colspan={columnCount}
                className="px-5 py-8 text-sm text-slate-500"
              >
                No tables were discovered in this snapshot.
              </div>
            </div>
          </div>
        ) : rows.length === 0 ? (
          <div role="rowgroup">
            <div role="row" aria-rowindex={2}>
              <div
                role="cell"
                aria-colindex={1}
                aria-colspan={columnCount}
                className="px-5 py-8 text-sm text-slate-500"
              >
                <div className="sticky left-5 inline-flex flex-wrap items-center gap-3">
                  <span>No columns match the current filter.</span>
                  {hasActiveFilter && (
                    <OutlinedButton
                      tone="neutral"
                      onClick={onClearFilter}
                      className="rounded-md px-3 py-1.5 text-xs font-medium"
                    >
                      Clear filter
                    </OutlinedButton>
                  )}
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div role="rowgroup" style={{ height: `${totalHeight}px`, position: 'relative' }}>
            {virtualRows.map((virtualRow) => {
              const row = rows[virtualRow.index];
              if (!row) return null;
              return (
                <div
                  key={row.id}
                  role="row"
                  aria-rowindex={virtualRow.index + 2}
                  data-index={virtualRow.index}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    height: `${virtualRow.size}px`,
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                  className={`group grid ${
                    allTablesMode
                      ? 'grid-cols-[180px_200px_190px_72px_145px_1fr_140px]'
                      : 'grid-cols-[56px_210px_200px_72px_145px_1fr_140px]'
                  } items-center border-b border-slate-100 bg-white px-4 hover:bg-slate-50`}
                >
                  {row.getAllCells().map((cell, cellIndex) => {
                    const isStickyColumn = allTablesMode
                      ? cell.column.id === 'tableRef'
                      : cell.column.id === 'name';
                    const isAfterStickyColumn = allTablesMode
                      ? cell.column.id === 'name'
                      : cell.column.id === 'types';
                    return (
                      <div
                        key={cell.id}
                        role="cell"
                        aria-colindex={cellIndex + 1}
                        className={
                          isStickyColumn
                            ? 'sticky left-0 z-[1] -ml-3 flex h-full items-center bg-white group-hover:bg-slate-50 pl-3 pr-2 min-w-0 shadow-[1px_0_0_0_var(--md-divider)]'
                            : isAfterStickyColumn
                              ? 'pl-3 pr-2 min-w-0'
                              : 'pr-2 min-w-0'
                        }
                      >
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </ScrollableRegion>
  );
}

export interface CatalogColumnPanelProps {
  selection: SnapshotSelection;
  tables: readonly CatalogTable[];
  activeTable: CatalogTable | undefined;
  allTablesMode: boolean;
  isLoading: boolean;
  error: unknown;
  isRetrying?: boolean;
  onRetry?: () => void;
  announceDebounceMs: number;
  emptyContext?: CatalogEmptyContext;
  canManageConnections?: boolean;
  onSelectTable: (table: CatalogTable) => void;
  onInspectClassification?: (target: {
    connectionId: string | null;
    snapshotId: string | null;
    table: string;
    column: string;
  }) => void;
}

export function CatalogColumnPanel({
  selection,
  tables,
  activeTable,
  allTablesMode,
  isLoading,
  error,
  isRetrying = false,
  onRetry,
  announceDebounceMs,
  emptyContext = { kind: 'select-snapshot' },
  canManageConnections = false,
  onSelectTable,
  onInspectClassification,
}: CatalogColumnPanelProps) {
  const announce = useLiveAnnounce();
  const [columnFilter, setColumnFilter] = useState('');
  const [unsupportedOnly, setUnsupportedOnly] = useState(false);
  const hasFilteredRef = useRef(false);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const columnFilterInputRef = useRef<HTMLInputElement | null>(null);

  const activeColumns = useMemo<CatalogColumnRow[]>(() => {
    if (allTablesMode) {
      return tables.flatMap((tbl) => {
        const tableRef = `${tbl.schema_name}.${tbl.table_name}`;
        return tbl.columns.map((col) => ({
          ...col,
          table: tbl,
          tableRef,
        }));
      });
    }
    if (!activeTable) return [];
    const tableRef = `${activeTable.schema_name}.${activeTable.table_name}`;
    return activeTable.columns.map((col) => ({
      ...col,
      table: activeTable,
      tableRef,
    }));
  }, [allTablesMode, tables, activeTable]);

  const filteredColumns = useMemo(() => {
    const term = columnFilter.trim().toLowerCase();
    return activeColumns.filter((col) => {
      if (unsupportedOnly && !col.unsupported_reason) return false;
      if (!term) return true;
      return [
        allTablesMode ? col.tableRef : null,
        col.name,
        col.logical_type,
        col.native_type,
        col.classification_label,
        formatClassificationLabel(col.classification_label),
        col.description,
      ]
        .filter((v): v is string => typeof v === 'string')
        .some((v) => v.toLowerCase().includes(term));
    });
  }, [activeColumns, allTablesMode, columnFilter, unsupportedOnly]);

  const popoverResetKey = `${allTablesMode ? 'all' : (activeTable?.id ?? '')}:${columnFilter}:${String(unsupportedOnly)}`;

  useEffect(() => {
    if (!hasFilteredRef.current) return;
    const timer = window.setTimeout(() => {
      announce(
        `Showing ${formatNumber(filteredColumns.length)} of ${formatNumber(activeColumns.length)} columns`,
      );
    }, announceDebounceMs);
    return () => window.clearTimeout(timer);
  }, [
    announce,
    announceDebounceMs,
    filteredColumns.length,
    activeColumns.length,
    columnFilter,
    unsupportedOnly,
  ]);

  const tableColumns = useMemo(
    () =>
      buildCatalogTableColumns({
        allTablesMode,
        connectionId: selection.connectionId,
        snapshotId: selection.snapshotId,
        onSelectTable,
        onInspectClassification,
      }),
    [
      allTablesMode,
      selection.connectionId,
      selection.snapshotId,
      onSelectTable,
      onInspectClassification,
    ],
  );

  const reactTable = useTable({
    features: CATALOG_TABLE_FEATURES,
    data: filteredColumns,
    columns: tableColumns,
  });

  const rows = reactTable.getRowModel().rows;
  const headerGroup = reactTable.getHeaderGroups()[0];
  const hasActiveFilter = columnFilter.trim().length > 0 || unsupportedOnly;
  const isUnavailable = Boolean(error) || (!selection.snapshotId && emptyContext.kind === 'error');
  const showColumnCount =
    Boolean(selection.snapshotId) &&
    !isLoading &&
    !error &&
    (allTablesMode ? tables.length > 0 : Boolean(activeTable));

  const isClearFilterVisible =
    !isLoading &&
    !error &&
    Boolean(selection.snapshotId) &&
    tables.length > 0 &&
    rows.length === 0 &&
    hasActiveFilter;
  const isErrorBannerVisible = Boolean(error) && !isLoading;

  const armClearFilterFocusRestore = useDismissFocusRestore({
    isVisible: isClearFilterVisible,
    returnFocusRef: columnFilterInputRef,
  });
  const armRetryFocusRestore = useDismissFocusRestore({
    isVisible: isErrorBannerVisible,
    returnFocusRef: columnFilterInputRef,
    restoreOnUnmount: true,
  });

  const handleClearFilter = () => {
    armClearFilterFocusRestore();
    hasFilteredRef.current = true;
    setColumnFilter('');
    setUnsupportedOnly(false);
  };

  const handleRetry = onRetry
    ? () => {
        if (isRetrying) return;
        armRetryFocusRestore();
        onRetry();
      }
    : undefined;

  return (
    <section
      aria-labelledby="column-grid-heading"
      className="lg:col-span-8 xl:col-span-9 rounded-xl border border-slate-200 bg-white shadow-xs flex flex-col overflow-hidden"
    >
      <div className="border-b border-slate-200 px-5 py-4 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="column-grid-heading" className="text-base font-semibold text-slate-900">
              {isUnavailable
                ? 'Catalog unavailable'
                : allTablesMode
                  ? 'All Tables'
                  : activeTable
                    ? `${activeTable.schema_name}.${activeTable.table_name}`
                    : 'Select a table'}
            </h2>
            {!isUnavailable && allTablesMode && tables.length > 0 ? (
              <p className="text-xs text-slate-600 mt-0.5">
                Searching columns across {formatNumber(tables.length)}{' '}
                {tables.length === 1 ? 'table' : 'tables'}. Click a table badge to focus it in the
                schema tree.
              </p>
            ) : (
              !isUnavailable &&
              activeTable && (
                <p className="text-xs text-slate-600 mt-0.5">
                  {activeTable.description ? `${activeTable.description} · ` : ''}PK:{' '}
                  <span className="font-mono">
                    {activeTable.primary_key.length > 0 ? activeTable.primary_key.join(', ') : '—'}
                  </span>
                  {activeTable.foreign_keys.length > 0 && (
                    <>
                      {' '}
                      · FKs:{' '}
                      <span className="font-mono">
                        {activeTable.foreign_keys
                          .map(
                            (fk) =>
                              `${fk.columns.join(',')} → ${fk.referenced_schema}.${fk.referenced_table}`,
                          )
                          .join('; ')}
                      </span>
                    </>
                  )}
                </p>
              )
            )}
          </div>

          {showColumnCount && (
            <div className="text-xs font-medium text-slate-600 bg-slate-100 rounded-md px-2.5 py-1">
              Showing {formatNumber(filteredColumns.length)} of {formatNumber(activeColumns.length)}{' '}
              columns
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-0 w-full sm:w-auto sm:min-w-[220px]">
            <Search
              className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400"
              aria-hidden="true"
            />
            <TextInput
              ref={columnFilterInputRef}
              type="search"
              aria-label="Filter columns by name, type, or label"
              value={columnFilter}
              onChange={(e) => {
                hasFilteredRef.current = true;
                setColumnFilter(e.target.value);
              }}
              placeholder="Filter columns by name, type, label, or docs…"
              className="w-full rounded-md pl-8 pr-3 py-1.5 text-sm"
            />
          </div>

          <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
            <Checkbox
              checked={unsupportedOnly}
              onChange={(e) => {
                hasFilteredRef.current = true;
                setUnsupportedOnly(e.target.checked);
              }}
            />
            Unsupported types only
          </label>
        </div>
      </div>

      <ScrollContainerRefContext value={scrollContainerRef}>
        <PopoverResetKeyContext value={popoverResetKey}>
          <CatalogVirtualizedGrid
            scrollContainerRef={scrollContainerRef}
            allTablesMode={allTablesMode}
            headerGroup={headerGroup}
            columnCount={tableColumns.length}
            rows={rows}
            isLoading={isLoading}
            error={error}
            isRetrying={isRetrying}
            onRetry={handleRetry}
            hasActiveFilter={hasActiveFilter}
            onClearFilter={handleClearFilter}
            snapshotId={selection.snapshotId}
            tableCount={tables.length}
            emptyContext={emptyContext}
            canManageConnections={canManageConnections}
          />
        </PopoverResetKeyContext>
      </ScrollContainerRefContext>
    </section>
  );
}
