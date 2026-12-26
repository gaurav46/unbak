import { useEffect, useRef } from 'react';
import { AlertTriangle, FolderTree, Search, Table2 } from 'lucide-react';
import type { CatalogTable } from '../api/types';
import { AsyncSection } from '../components/AsyncSection';
import { EmptyState } from '../components/EmptyState';
import { OutlinedButton, TextInput } from '../components/FormControls';
import type { CatalogEmptyContext } from '../components/SchemaChangesPanel';
import { SkeletonListRows } from '../components/Skeleton';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { formatBytes, formatNumber } from '../lib/format';
import { formatRbacRequirement } from '../lib/rbacGuidance';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';

const DEFAULT_TABLE_FILTER_ANNOUNCE_DEBOUNCE_MS = 300;

export function computeUnsupportedCountByTableId(
  tables: readonly CatalogTable[],
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const table of tables) {
    let count = 0;
    for (const column of table.columns) {
      if (column.unsupported_reason) {
        count += 1;
      }
    }
    counts.set(table.id, count);
  }
  return counts;
}

export interface CatalogSchemaSidebarProps {
  snapshotId: string | null;
  tables: readonly CatalogTable[];
  filteredTables: readonly CatalogTable[];
  tablesBySchema: Readonly<Record<string, readonly CatalogTable[]>>;
  unsupportedCountByTableId: ReadonlyMap<string, number>;
  activeTable: CatalogTable | undefined;
  allTablesMode: boolean;
  onToggleAllTablesMode: () => void;
  tableFilter: string;
  onChangeTableFilter: (value: string) => void;
  onSelectTable: (table: CatalogTable) => void;
  isLoading: boolean;
  error: unknown;
  isFetching: boolean;
  onRetry: () => void;
  emptyContext?: CatalogEmptyContext;
  canManageConnections?: boolean;
  onGoToConnections?: () => void;
  announceDebounceMs?: number;
}

export function CatalogSchemaSidebar({
  snapshotId,
  tables,
  filteredTables,
  tablesBySchema,
  unsupportedCountByTableId,
  activeTable,
  allTablesMode,
  onToggleAllTablesMode,
  tableFilter,
  onChangeTableFilter,
  onSelectTable,
  isLoading,
  error,
  isFetching,
  onRetry,
  emptyContext = { kind: 'select-snapshot' },
  canManageConnections = false,
  onGoToConnections,
  announceDebounceMs = DEFAULT_TABLE_FILTER_ANNOUNCE_DEBOUNCE_MS,
}: CatalogSchemaSidebarProps) {
  const announce = useLiveAnnounce();
  const hasFilteredRef = useRef(false);
  const prevTableFilterRef = useRef(tableFilter);
  const tableFilterInputRef = useRef<HTMLInputElement | null>(null);
  const isEmptyFilterVisible =
    Boolean(snapshotId) && !isLoading && !error && tables.length > 0 && filteredTables.length === 0;
  const armClearFilterFocusRestore = useDismissFocusRestore({
    isVisible: isEmptyFilterVisible,
    returnFocusRef: tableFilterInputRef,
  });

  const handleClearTableFilter = () => {
    armClearFilterFocusRestore();
    onChangeTableFilter('');
  };

  useEffect(() => {
    if (prevTableFilterRef.current !== tableFilter) {
      hasFilteredRef.current = true;
      prevTableFilterRef.current = tableFilter;
    }
    if (!hasFilteredRef.current) return;
    const timer = window.setTimeout(() => {
      announce(
        `Showing ${formatNumber(filteredTables.length)} of ${formatNumber(tables.length)} tables`,
      );
    }, announceDebounceMs);
    return () => window.clearTimeout(timer);
  }, [announce, announceDebounceMs, filteredTables.length, tables.length, tableFilter]);

  return (
    <aside
      aria-label="Schema and table tree"
      className="lg:col-span-4 xl:col-span-3 rounded-xl border border-slate-200 bg-white shadow-xs overflow-hidden"
    >
      <div className="border-b border-slate-200 px-4 py-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <FolderTree className="h-4 w-4 shrink-0 text-indigo-600" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-slate-900 truncate">Schemas &amp; Tables</h2>
          </div>
          {tables.length > 0 && (
            <button
              type="button"
              aria-pressed={allTablesMode}
              onClick={onToggleAllTablesMode}
              className={`shrink-0 rounded-md px-2 py-1 text-xs font-semibold transition-colors cursor-pointer ${
                allTablesMode
                  ? 'bg-indigo-600 text-white hover:bg-indigo-700'
                  : 'border border-outline bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              All Tables
            </button>
          )}
        </div>
        {tables.length > 0 && (
          <div className="space-y-1">
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400"
                aria-hidden="true"
              />
              <TextInput
                ref={tableFilterInputRef}
                type="search"
                aria-label="Filter schemas and tables"
                value={tableFilter}
                onChange={(e) => onChangeTableFilter(e.target.value)}
                placeholder="Search schemas or tables…"
                className="w-full rounded-md pl-8 pr-2.5 py-1 text-xs"
              />
            </div>
            {tableFilter.trim().length > 0 && (
              <div data-testid="catalog-table-match-count" className="text-[11px] text-slate-500">
                Showing {formatNumber(filteredTables.length)} of {formatNumber(tables.length)}{' '}
                tables
              </div>
            )}
          </div>
        )}
      </div>

      <div className="p-3 space-y-3">
        {!snapshotId ? (
          emptyContext.kind === 'loading' ? (
            <SkeletonListRows
              rows={6}
              compact
              label="Loading catalog tree…"
              className="px-1 py-2"
            />
          ) : emptyContext.kind === 'error' ? (
            <EmptyState
              compact
              icon={<FolderTree className="h-4 w-4" />}
              title="Catalog unavailable"
              description="Use Retry above to reload connections or snapshots."
            />
          ) : emptyContext.kind === 'no-connections' || emptyContext.kind === 'no-snapshots' ? (
            <EmptyState
              compact
              icon={<FolderTree className="h-4 w-4" />}
              title="No snapshot selected"
              description={
                emptyContext.kind === 'no-connections'
                  ? canManageConnections
                    ? 'Register a source connection and discover a snapshot to browse schemas and tables.'
                    : 'Schemas and tables appear once a source connection is registered and a snapshot is discovered.'
                  : canManageConnections
                    ? 'Discover a snapshot for this connection to browse schemas and tables.'
                    : 'Schemas and tables appear once a snapshot is discovered for this connection.'
              }
              note={
                !canManageConnections
                  ? formatRbacRequirement(
                      'connections:manage',
                      'register sources and run discovery scans',
                    )
                  : undefined
              }
              action={
                canManageConnections && onGoToConnections
                  ? {
                      label: 'Go to Connections & Snapshots',
                      onClick: onGoToConnections,
                      variant: 'primary',
                    }
                  : undefined
              }
            />
          ) : (
            <EmptyState
              compact
              icon={<FolderTree className="h-4 w-4" />}
              title="Select a snapshot."
              description="Choose a source connection and snapshot above to browse schemas and tables."
            />
          )
        ) : (
          <AsyncSection
            isLoading={isLoading}
            error={error}
            isEmpty={tables.length === 0}
            onRetry={onRetry}
            isRetrying={isFetching}
            loadingLabel="Loading catalog tree…"
            loadingVariant="compact"
            loadingCount={6}
            loadingClassName="px-1 py-2"
            errorTitle="Unable to load catalog."
            empty={
              <EmptyState
                compact
                icon={<Table2 className="h-4 w-4" />}
                title="No tables in this snapshot"
                description="Discovery completed without cataloging any tables for this snapshot."
              />
            }
          >
            {filteredTables.length === 0 ? (
              <div className="px-2 py-4 flex flex-col items-start gap-2 text-xs text-slate-500">
                <span>No tables match &ldquo;{tableFilter.trim()}&rdquo;.</span>
                <OutlinedButton
                  tone="neutral"
                  onClick={handleClearTableFilter}
                  className="rounded-md px-2.5 py-1 text-xs font-medium"
                >
                  Clear filter
                </OutlinedButton>
              </div>
            ) : (
              Object.entries(tablesBySchema).map(([schema, schemaTables]) => (
                <div key={schema}>
                  <div className="px-2 py-1 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                    {schema}
                  </div>
                  <ul className="mt-1 space-y-1">
                    {schemaTables.map((tbl) => {
                      const isSelected = !allTablesMode && activeTable?.id === tbl.id;
                      const unsupportedCount = unsupportedCountByTableId.get(tbl.id) ?? 0;
                      return (
                        <li key={tbl.id}>
                          <button
                            type="button"
                            aria-pressed={isSelected}
                            onClick={() => onSelectTable(tbl)}
                            className={`w-full rounded-lg px-2.5 py-2 text-left transition-colors ${
                              isSelected
                                ? 'bg-indigo-50 text-indigo-950 ring-1 ring-indigo-200'
                                : 'hover:bg-slate-50 text-slate-800'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="flex min-w-0 flex-1 items-center gap-1.5 text-sm font-medium">
                                <Table2
                                  className="h-3.5 w-3.5 shrink-0 text-slate-400"
                                  aria-hidden="true"
                                />
                                <span className="truncate" title={tbl.table_name}>
                                  {tbl.table_name}
                                </span>
                              </span>
                              <span className="shrink-0 whitespace-nowrap rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-mono text-slate-600">
                                {formatNumber(tbl.columns.length)} cols
                              </span>
                            </div>
                            <div className="mt-1 flex items-center justify-between text-[11px] text-slate-500">
                              <span>
                                {tbl.estimated_rows != null
                                  ? `${formatNumber(tbl.estimated_rows)} rows`
                                  : 'rows unknown'}
                              </span>
                              <span>
                                {tbl.estimated_bytes != null
                                  ? formatBytes(tbl.estimated_bytes)
                                  : ''}
                              </span>
                            </div>
                            <UnsupportedCount count={unsupportedCount} />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))
            )}
          </AsyncSection>
        )}
      </div>
    </aside>
  );
}

function UnsupportedCount({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <div className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium text-amber-800">
      <AlertTriangle className="h-3 w-3" aria-hidden="true" />
      {count} unsupported
    </div>
  );
}
