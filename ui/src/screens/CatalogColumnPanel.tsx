import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { flexRender, useTable, type HeaderGroup, type Row } from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import { AlertCircle, ListFilter, RefreshCw, Search, X } from 'lucide-react';
import type { CatalogTable } from '../api/types';
import { CountBadge } from '../components/CountBadge';
import { Checkbox, OutlinedButton, TextInput } from '../components/FormControls';
import type { CatalogEmptyContext } from '../components/SchemaChangesPanel';
import { ScrollableRegion } from '../components/ScrollableRegion';
import { SkeletonTableRows } from '../components/Skeleton';
import type { SnapshotSelection } from '../components/SnapshotPicker';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { formatNumber } from '../lib/format';
import { useDebouncedValue } from '../lib/useDebouncedValue';
import { useDismissFocusRestore, useListRemovalFocus } from '../lib/useDismissFocusRestore';
import { observeElementRectWithFallback } from '../lib/virtualizer';
import {
  buildCatalogTableColumns,
  CATALOG_TABLE_FEATURES,
  PopoverResetKeyContext,
  ScrollContainerRefContext,
  type CatalogColumnRow,
  type CatalogTableFeatures,
} from './catalogColumnDefs';
import {
  buildCatalogFacetGroups,
  countActiveCatalogFacets,
  EMPTY_CATALOG_FACET_FILTERS,
  filterCatalogColumns,
  getActiveCatalogFacetChips,
  isUnsupportedOnlyFacet,
  removeCatalogFacetValue,
  serializeCatalogFacetFilters,
  setUnsupportedOnlyFacet,
  toggleCatalogFacetValue,
  type CatalogColumnFacetFilters,
  type CatalogFacetGroupKey,
} from './catalogColumnFilters';

const FILTERS_POPOVER_VIEWPORT_MARGIN = 8;
const FILTERS_POPOVER_GAP = 8;

const FOCUSABLE_SELECTOR =
  'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), iframe, [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"])';

function isElementFocusable(el: HTMLElement, boundary: HTMLElement): boolean {
  if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') {
    return false;
  }
  if (el.hidden || el.closest('[hidden], [inert]')) {
    return false;
  }

  let current: HTMLElement | null = el;
  while (current && current !== boundary) {
    const style = window.getComputedStyle(current);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }
    current = current.parentElement;
  }

  return true;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) =>
    isElementFocusable(el, container),
  );
}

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
              <div role="cell" aria-colindex={1} aria-colspan={columnCount} className="px-4 py-2">
                <SkeletonTableRows rows={8} columns={columnCount} label="Loading columns…" />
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
                className={
                  emptyContext.kind === 'loading' ? 'px-4 py-2' : 'px-5 py-8 text-sm text-slate-500'
                }
              >
                {emptyContext.kind === 'loading' ? (
                  <SkeletonTableRows rows={8} columns={columnCount} label="Loading columns…" />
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
  const filtersPopoverId = useId();
  const [columnFilter, setColumnFilter] = useState('');
  const [facetFilters, setFacetFilters] = useState<CatalogColumnFacetFilters>(
    EMPTY_CATALOG_FACET_FILTERS,
  );
  const [isFiltersOpen, setIsFiltersOpen] = useState(false);
  const [facetSearch, setFacetSearch] = useState('');
  const debouncedFacetSearch = useDebouncedValue(facetSearch, {
    delayMs: announceDebounceMs,
    flushImmediately: (value) => value.trim().length === 0,
  });
  const hasFilteredRef = useRef(false);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const columnFilterInputRef = useRef<HTMLInputElement | null>(null);
  const filtersButtonRef = useRef<HTMLButtonElement | null>(null);
  const filtersPopoverRef = useRef<HTMLDivElement | null>(null);
  const facetSearchInputRef = useRef<HTMLInputElement | null>(null);

  const unsupportedOnly = isUnsupportedOnlyFacet(facetFilters);
  const activeFacetCount = countActiveCatalogFacets(facetFilters);
  const activeChips = useMemo(() => getActiveCatalogFacetChips(facetFilters), [facetFilters]);
  const serializedFacetFilters = useMemo(
    () => serializeCatalogFacetFilters(facetFilters),
    [facetFilters],
  );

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

  const filteredColumns = useMemo(
    () => filterCatalogColumns(activeColumns, columnFilter, facetFilters, allTablesMode),
    [activeColumns, columnFilter, facetFilters, allTablesMode],
  );

  const facetGroups = useMemo(
    () =>
      isFiltersOpen
        ? buildCatalogFacetGroups(activeColumns, columnFilter, facetFilters, allTablesMode)
        : [],
    [isFiltersOpen, activeColumns, columnFilter, facetFilters, allTablesMode],
  );

  const visibleFacetGroups = useMemo(() => {
    const query = facetSearch.trim().toLowerCase();
    return facetGroups
      .map((group) => {
        if (!query) return group;
        if (group.label.toLowerCase().includes(query)) return group;
        return {
          ...group,
          options: group.options.filter(
            (opt) =>
              opt.label.toLowerCase().includes(query) || opt.value.toLowerCase().includes(query),
          ),
        };
      })
      .filter((group) => group.options.length > 0);
  }, [facetGroups, facetSearch]);

  const popoverResetKey = `${selection.snapshotId ?? ''}:${allTablesMode ? 'all' : (activeTable?.id ?? '')}:${columnFilter}:${serializedFacetFilters}`;
  const filtersContextKey = `${selection.snapshotId ?? ''}:${activeTable?.id ?? ''}:${String(allTablesMode)}`;
  const [prevFiltersContextKey, setPrevFiltersContextKey] = useState(filtersContextKey);
  if (prevFiltersContextKey !== filtersContextKey) {
    setPrevFiltersContextKey(filtersContextKey);
    if (isFiltersOpen) {
      setIsFiltersOpen(false);
    }
    if (facetSearch !== '') {
      setFacetSearch('');
    }
  }

  useEffect(() => {
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
      scrollContainerRef.current.scrollLeft = 0;
    }
  }, [activeTable?.id, allTablesMode, selection.snapshotId]);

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
    serializedFacetFilters,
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
  const hasActiveFilter = columnFilter.trim().length > 0 || activeFacetCount > 0;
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
  const armFiltersPopoverFocusRestore = useDismissFocusRestore({
    isVisible: isFiltersOpen,
    returnFocusRef: filtersButtonRef,
  });
  const armClearChipsFocusRestore = useDismissFocusRestore({
    isVisible: activeChips.length > 0,
    returnFocusRef: filtersButtonRef,
  });
  const { armRemovalFocus: armChipRemovalFocus, getItemRef: getChipRemoveRef } =
    useListRemovalFocus({
      itemCount: activeChips.length,
      fallbackRef: filtersButtonRef,
    });

  const closeFiltersPopover = useCallback(
    (restoreFocus: boolean) => {
      if (restoreFocus) {
        armFiltersPopoverFocusRestore();
      }
      setIsFiltersOpen(false);
      setFacetSearch('');
    },
    [armFiltersPopoverFocusRestore],
  );

  const positionFiltersPopover = useCallback(() => {
    const triggerEl = filtersButtonRef.current;
    const popoverEl = filtersPopoverRef.current;
    if (!triggerEl || !popoverEl) return;

    const triggerRect = triggerEl.getBoundingClientRect();
    const popoverRect = popoverEl.getBoundingClientRect();
    const popoverWidth = popoverRect.width > 0 ? popoverRect.width : 320;
    const popoverHeight = popoverRect.height > 0 ? popoverRect.height : 420;

    const preferredLeft =
      triggerRect.left + popoverWidth <= window.innerWidth - FILTERS_POPOVER_VIEWPORT_MARGIN
        ? triggerRect.left
        : triggerRect.right - popoverWidth;
    const maxLeft = Math.max(
      FILTERS_POPOVER_VIEWPORT_MARGIN,
      window.innerWidth - popoverWidth - FILTERS_POPOVER_VIEWPORT_MARGIN,
    );
    const left = Math.min(Math.max(FILTERS_POPOVER_VIEWPORT_MARGIN, preferredLeft), maxLeft);

    const belowTop = triggerRect.bottom + FILTERS_POPOVER_GAP;
    const aboveTop = triggerRect.top - popoverHeight - FILTERS_POPOVER_GAP;
    const maxTop = Math.max(
      FILTERS_POPOVER_VIEWPORT_MARGIN,
      window.innerHeight - popoverHeight - FILTERS_POPOVER_VIEWPORT_MARGIN,
    );
    const top =
      belowTop + popoverHeight <= window.innerHeight - FILTERS_POPOVER_VIEWPORT_MARGIN
        ? belowTop
        : aboveTop >= FILTERS_POPOVER_VIEWPORT_MARGIN
          ? aboveTop
          : Math.min(belowTop, maxTop);

    popoverEl.style.left = `${left}px`;
    popoverEl.style.top = `${top}px`;
  }, []);

  useLayoutEffect(() => {
    if (!isFiltersOpen) return;
    positionFiltersPopover();
  }, [isFiltersOpen, visibleFacetGroups.length, activeChips.length, positionFiltersPopover]);

  useEffect(() => {
    if (!isFiltersOpen) return;
    facetSearchInputRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeFiltersPopover(true);
        return;
      }

      if (event.key === 'Tab') {
        const popoverEl = filtersPopoverRef.current;
        if (!popoverEl) return;

        const focusable = getFocusableElements(popoverEl);
        if (focusable.length === 0) {
          event.preventDefault();
          popoverEl.focus();
          return;
        }

        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        const active = document.activeElement;
        const activeIndex = active instanceof HTMLElement ? focusable.indexOf(active) : -1;

        if (
          activeIndex === -1 &&
          active instanceof HTMLElement &&
          active !== popoverEl &&
          popoverEl.contains(active)
        ) {
          event.preventDefault();
          if (event.shiftKey) {
            let prevTarget: HTMLElement | undefined;
            for (let i = focusable.length - 1; i >= 0; i -= 1) {
              if (
                active.compareDocumentPosition(focusable[i]!) & Node.DOCUMENT_POSITION_PRECEDING
              ) {
                prevTarget = focusable[i];
                break;
              }
            }
            (prevTarget ?? last).focus();
          } else {
            const nextTarget = focusable.find((el) =>
              Boolean(active.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING),
            );
            (nextTarget ?? first).focus();
          }
          return;
        }

        if (event.shiftKey) {
          if (activeIndex <= 0) {
            event.preventDefault();
            last.focus();
          }
        } else if (activeIndex === -1 || activeIndex === focusable.length - 1) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (
        filtersButtonRef.current?.contains(target) ||
        filtersPopoverRef.current?.contains(target)
      ) {
        return;
      }
      closeFiltersPopover(false);
    };

    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (
        filtersButtonRef.current?.contains(target) ||
        filtersPopoverRef.current?.contains(target)
      ) {
        return;
      }
      closeFiltersPopover(false);
    };

    const handleReposition = (event?: Event) => {
      if (
        event?.type === 'scroll' &&
        event.target instanceof Node &&
        filtersPopoverRef.current?.contains(event.target)
      ) {
        return;
      }
      positionFiltersPopover();
    };

    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('focusin', handleFocusIn);
    window.addEventListener('resize', handleReposition, { passive: true });
    window.addEventListener('scroll', handleReposition, { passive: true, capture: true });

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('focusin', handleFocusIn);
      window.removeEventListener('resize', handleReposition);
      window.removeEventListener('scroll', handleReposition, { capture: true });
    };
  }, [isFiltersOpen, closeFiltersPopover, positionFiltersPopover]);

  const handleToggleFacet = (group: CatalogFacetGroupKey, value: string) => {
    hasFilteredRef.current = true;
    setFacetFilters((prev) => toggleCatalogFacetValue(prev, group, value));
  };

  const handleRemoveChip = (index: number, group: CatalogFacetGroupKey, value: string) => {
    armChipRemovalFocus(index);
    hasFilteredRef.current = true;
    setFacetFilters((prev) => removeCatalogFacetValue(prev, group, value));
  };

  const handleClearFacetsOnly = () => {
    hasFilteredRef.current = true;
    setFacetFilters(EMPTY_CATALOG_FACET_FILTERS);
    facetSearchInputRef.current?.focus();
  };

  const handleClearAllFromChips = () => {
    armClearChipsFocusRestore();
    hasFilteredRef.current = true;
    setColumnFilter('');
    setFacetFilters(EMPTY_CATALOG_FACET_FILTERS);
  };

  const handleClearFilter = () => {
    armClearFilterFocusRestore();
    hasFilteredRef.current = true;
    setColumnFilter('');
    setFacetFilters(EMPTY_CATALOG_FACET_FILTERS);
  };

  const handleRetry = onRetry
    ? () => {
        if (isRetrying) return;
        armRetryFocusRestore();
        onRetry();
      }
    : undefined;

  const trimmedFacetSearch = facetSearch.trim();
  const trimmedDebouncedFacetSearch = debouncedFacetSearch.trim();
  const emptyFacetMessage =
    trimmedFacetSearch.length === 0
      ? 'No filters available.'
      : trimmedDebouncedFacetSearch === trimmedFacetSearch
        ? `No filters match “${trimmedDebouncedFacetSearch}”.`
        : 'No filters match your search.';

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
          <div className="relative flex-1 min-w-0 w-full sm:w-auto sm:min-w-[220px] sm:max-w-md">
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

          <OutlinedButton
            ref={filtersButtonRef}
            tone={activeFacetCount > 0 || isFiltersOpen ? 'primary' : 'neutral'}
            aria-expanded={isFiltersOpen}
            aria-controls={isFiltersOpen ? filtersPopoverId : undefined}
            aria-haspopup="dialog"
            onClick={() => {
              if (isFiltersOpen) {
                closeFiltersPopover(false);
              } else {
                setIsFiltersOpen(true);
              }
            }}
            className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium shrink-0 transition-colors cursor-pointer"
          >
            <ListFilter className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Filters</span>
            {activeFacetCount > 0 && (
              <CountBadge
                count={activeFacetCount}
                tone="indigo"
                srSuffix={activeFacetCount === 1 ? 'active filter' : 'active filters'}
                className="tabular-nums"
              />
            )}
          </OutlinedButton>

          <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer sm:ml-auto">
            <Checkbox
              checked={unsupportedOnly}
              onChange={(e) => {
                hasFilteredRef.current = true;
                setFacetFilters((prev) => setUnsupportedOnlyFacet(prev, e.target.checked));
              }}
            />
            Unsupported types only
          </label>
        </div>

        {activeChips.length > 0 && (
          <div
            role="region"
            aria-label="Active column filters"
            className="flex flex-wrap items-center gap-2"
          >
            {activeChips.map((chip, index) => (
              <span
                key={`${chip.group}:${chip.value}`}
                className="inline-flex items-center gap-1.5 rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-xs font-medium text-indigo-800"
              >
                <span>
                  {chip.groupLabel}: {chip.label}
                </span>
                <button
                  ref={getChipRemoveRef(index)}
                  type="button"
                  aria-label={`Remove ${chip.groupLabel}: ${chip.label} filter`}
                  onClick={() => handleRemoveChip(index, chip.group, chip.value)}
                  className="inline-flex h-4 w-4 items-center justify-center rounded-full text-indigo-700 hover:bg-indigo-100 hover:text-indigo-900 transition-colors cursor-pointer"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              </span>
            ))}
            <button
              type="button"
              onClick={handleClearAllFromChips}
              className="rounded-md px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 hover:text-indigo-700 transition-colors cursor-pointer"
            >
              Clear all filters
            </button>
          </div>
        )}
      </div>

      {isFiltersOpen &&
        createPortal(
          <div
            ref={filtersPopoverRef}
            id={filtersPopoverId}
            role="dialog"
            aria-label="Filter columns"
            tabIndex={-1}
            style={{
              position: 'fixed',
              top: FILTERS_POPOVER_VIEWPORT_MARGIN,
              left: FILTERS_POPOVER_VIEWPORT_MARGIN,
            }}
            className="z-50 flex w-80 max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-lg"
          >
            <div className="border-b border-slate-200 bg-slate-50 p-3">
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400"
                  aria-hidden="true"
                />
                <TextInput
                  ref={facetSearchInputRef}
                  type="search"
                  aria-label="Search filters"
                  value={facetSearch}
                  onChange={(e) => setFacetSearch(e.target.value)}
                  placeholder="Search filters…"
                  className="w-full rounded-md pl-8 pr-3 py-1 text-xs"
                />
              </div>
            </div>

            <ScrollableRegion axis="y" ariaLabel="Filter options" className="max-h-[380px] p-3">
              <div role="status" aria-live="polite" aria-atomic="true">
                {visibleFacetGroups.length === 0 && (
                  <p className="px-1.5 py-4 text-center text-xs text-slate-500">
                    {emptyFacetMessage}
                  </p>
                )}
              </div>
              {visibleFacetGroups.length > 0 && (
                <div className="space-y-4">
                  {visibleFacetGroups.map((group) => (
                    <fieldset key={group.key} className="space-y-1">
                      <legend className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                        {group.label}
                      </legend>
                      {group.options.map((option, optionIndex) => {
                        const countId = `${filtersPopoverId}-${group.key}-${String(optionIndex)}-count`;
                        return (
                          <div
                            key={`${group.key}:${option.value}`}
                            className="flex items-center justify-between gap-2 rounded px-1.5 py-1 hover:bg-slate-50"
                          >
                            <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                              <Checkbox
                                checked={option.selected}
                                aria-describedby={countId}
                                onChange={() => handleToggleFacet(group.key, option.value)}
                              />
                              <span
                                className={`truncate text-xs text-slate-900 ${group.monospace ? 'font-mono' : ''}`}
                              >
                                {option.label}
                              </span>
                            </label>
                            <span
                              id={countId}
                              className="shrink-0 text-[11px] font-medium text-slate-500 tabular-nums"
                            >
                              {formatNumber(option.count)}
                            </span>
                          </div>
                        );
                      })}
                    </fieldset>
                  ))}
                </div>
              )}
            </ScrollableRegion>

            <div className="flex items-center justify-between border-t border-slate-200 bg-slate-50 px-3 py-2.5">
              <button
                type="button"
                disabled={activeFacetCount === 0}
                onClick={handleClearFacetsOnly}
                className="rounded-md px-2 py-1 text-xs font-medium text-slate-600 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
              >
                Clear all
              </button>
              <button
                type="button"
                onClick={() => closeFiltersPopover(true)}
                className="rounded-md bg-indigo-600 px-3 py-1 text-xs font-medium text-white hover:bg-indigo-700 transition-colors cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>,
          document.body,
        )}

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
