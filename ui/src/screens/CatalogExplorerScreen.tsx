import { useEffect, useMemo, useRef, useState } from 'react';
import {
  columnSizingFeature,
  flexRender,
  tableFeatures,
  useTable,
  type ColumnDef,
} from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import { AlertTriangle, FolderTree, GitCompareArrows, Search, Table2 } from 'lucide-react';
import { useCatalog, useConnections, useSchemaChanges, useSnapshots } from '../api/hooks';
import type { CatalogColumn, CatalogTable } from '../api/types';
import { AsyncSection } from '../components/AsyncSection';
import { DetailPopover } from '../components/DetailPopover';
import { EmptyState } from '../components/EmptyState';
import { Checkbox, TextInput } from '../components/FormControls';
import { LoadingStatus } from '../components/LiveStatusRegion';
import { PermissionGateNotice } from '../components/PermissionGateNotice';
import { SchemaChangesPanel, type CatalogEmptyContext } from '../components/SchemaChangesPanel';
import { ScrollableRegion } from '../components/ScrollableRegion';
import {
  SnapshotPicker,
  type SnapshotChangeOptions,
  type SnapshotSelection,
} from '../components/SnapshotPicker';
import { StageHandoffBar } from '../components/StageHandoffBar';
import { ClassificationBadge } from '../components/StatusBadge';
import { Tabs, type TabItem } from '../components/Tabs';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useSession } from '../context/SessionContext';
import { formatBytes, formatNumber } from '../lib/format';
import { resolveStageSelectHandler, useGovernanceStageReadiness } from '../lib/governanceStages';
import { formatClassificationLabel } from '../lib/presentation';
import { formatRbacRequirement } from '../lib/rbacGuidance';
import { isModifiedClick, serializeRoute, type AppRoute, type CatalogView } from '../lib/router';
import { buildDefaultScreenAction } from '../lib/screenAccess';
import type { ScreenId } from '../lib/screenMeta';

export const FILTER_ANNOUNCE_DEBOUNCE_MS = 300;

/** Track width of the sticky `name` column (`210px` in `grid-cols-[56px_210px_...]`). */
const STICKY_NAME_COLUMN_WIDTH_PX = 210;
/** Left bleed applied to sticky `name` cells via `-ml-3` (`0.75rem` = `12px`). */
const STICKY_NAME_COLUMN_LEFT_BLEED_PX = 12;
/** Extra horizontal clearance for the 1px divider and `:focus-visible` outline + offset (up to 6px at >=1920px). */
const STICKY_COLUMN_FOCUS_BUFFER_PX = 10;
/** Total `scroll-padding-left` offset (`232px`) keeping focused controls clear of the sticky `name` column. */
const STICKY_NAME_COLUMN_SCROLL_PADDING_LEFT_PX =
  STICKY_NAME_COLUMN_WIDTH_PX + STICKY_NAME_COLUMN_LEFT_BLEED_PX + STICKY_COLUMN_FOCUS_BUFFER_PX;

const CATALOG_TABLE_FEATURES = tableFeatures({
  columnSizingFeature,
});
type CatalogTableFeatures = typeof CATALOG_TABLE_FEATURES;

interface CatalogColumnRow extends CatalogColumn {
  table: CatalogTable;
  tableRef: string;
}

interface CatalogExplorerScreenProps {
  selection: SnapshotSelection;
  selectedTable?: string | null;
  onSelectTable?: (table: string | null) => void;
  onChangeSelection: (next: SnapshotSelection, options?: SnapshotChangeOptions) => void;
  onInspectClassification?: (target: {
    connectionId: string | null;
    snapshotId: string | null;
    table: string;
    column: string;
  }) => void;
  view?: CatalogView;
  onChangeView?: (view: CatalogView) => void;
  onOpenPolicy?: (policyId: string, tableKey?: string) => void;
  onSelectScreen?: (screen: ScreenId) => void;
  onNavigate?: (route: AppRoute) => boolean;
}

export function CatalogExplorerScreen({
  selection,
  selectedTable = null,
  onSelectTable,
  onChangeSelection,
  onInspectClassification,
  view = 'tree',
  onChangeView,
  onOpenPolicy,
  onSelectScreen,
  onNavigate,
}: CatalogExplorerScreenProps) {
  const { user, hasPermission } = useSession();
  const canReadCatalog = hasPermission('catalog:read');
  const canManageConnections = hasPermission('connections:manage');
  const governanceReadiness = useGovernanceStageReadiness({ enabled: canReadCatalog });
  const handleSelectStage = resolveStageSelectHandler(onSelectScreen, onNavigate);
  const connectionsQuery = useConnections({ enabled: canReadCatalog });
  const catalogQuery = useCatalog(canReadCatalog ? selection.snapshotId : null);
  const snapshotsQuery = useSnapshots(canReadCatalog ? selection.connectionId : null);
  const snapshotChangesQuery = useSchemaChanges({
    connection_id: selection.connectionId,
    snapshot_id: selection.snapshotId,
    enabled: canReadCatalog && Boolean(selection.connectionId || selection.snapshotId),
  });
  const announce = useLiveAnnounce();

  const emptyContext: CatalogEmptyContext = useMemo(() => {
    if (
      connectionsQuery.isLoading ||
      (Boolean(selection.connectionId) && snapshotsQuery.isLoading)
    ) {
      return { kind: 'loading' };
    }
    if (connectionsQuery.isSuccess && (connectionsQuery.data?.length ?? 0) === 0) {
      return { kind: 'no-connections' };
    }
    if (
      Boolean(selection.connectionId) &&
      snapshotsQuery.isSuccess &&
      (snapshotsQuery.data?.length ?? 0) === 0
    ) {
      return { kind: 'no-snapshots' };
    }
    return { kind: 'select-snapshot' };
  }, [
    connectionsQuery.isLoading,
    connectionsQuery.isSuccess,
    connectionsQuery.data,
    selection.connectionId,
    snapshotsQuery.isLoading,
    snapshotsQuery.isSuccess,
    snapshotsQuery.data,
  ]);
  const handleGoToConnections = handleSelectStage
    ? () => handleSelectStage('connections')
    : undefined;

  const [localView, setLocalView] = useState<CatalogView>(view);
  const activeView = onChangeView ? view : localView;
  const setActiveView = (next: CatalogView) => {
    if (onChangeView) {
      onChangeView(next);
    } else {
      setLocalView(next);
    }
  };

  const unresolvedChangeCount = useMemo(
    () => (snapshotChangesQuery.data ?? []).filter((c) => c.status === 'unresolved').length,
    [snapshotChangesQuery.data],
  );

  const catalogTabs = useMemo<readonly TabItem<CatalogView>[]>(
    () => [
      {
        id: 'tree',
        label: 'Catalog Tree',
        icon: <FolderTree className="h-3.5 w-3.5" aria-hidden="true" />,
      },
      {
        id: 'changes',
        label: 'Schema Changes',
        icon: <GitCompareArrows className="h-3.5 w-3.5" aria-hidden="true" />,
        badge:
          unresolvedChangeCount > 0 ? (
            <span
              data-testid="schema-changes-tab-count"
              className="inline-flex min-w-[18px] h-[18px] items-center justify-center rounded-full bg-rose-700 px-1.5 text-[10px] font-bold leading-none text-white"
            >
              {unresolvedChangeCount}
            </span>
          ) : undefined,
      },
    ],
    [unresolvedChangeCount],
  );

  const baselineSnapshot = useMemo(() => {
    const prevId = snapshotChangesQuery.data?.[0]?.previous_snapshot_id;
    const list = snapshotsQuery.data ?? [];
    if (prevId) {
      return list.find((s) => s.id === prevId) ?? null;
    }
    if (!selection.snapshotId || list.length < 2) return null;
    const sorted = [...list].sort((a, b) => b.discovered_at.localeCompare(a.discovered_at));
    const idx = sorted.findIndex((s) => s.id === selection.snapshotId);
    return idx >= 0 && idx + 1 < sorted.length ? sorted[idx + 1]! : null;
  }, [snapshotChangesQuery.data, snapshotsQuery.data, selection.snapshotId]);

  const [localSelectedTableId, setLocalSelectedTableId] = useState<string | null>(null);
  const [tableFilter, setTableFilter] = useState('');
  const [allTablesMode, setAllTablesMode] = useState(false);
  const [columnFilter, setColumnFilter] = useState('');
  const [unsupportedOnly, setUnsupportedOnly] = useState(false);
  const hasFilteredRef = useRef(false);

  const tables = useMemo(() => catalogQuery.data?.tables ?? [], [catalogQuery.data]);
  const filteredTables = useMemo(() => {
    const term = tableFilter.trim().toLowerCase();
    if (!term) return tables;
    return tables.filter(
      (tbl) =>
        tbl.schema_name.toLowerCase().includes(term) ||
        tbl.table_name.toLowerCase().includes(term) ||
        `${tbl.schema_name}.${tbl.table_name}`.toLowerCase().includes(term),
    );
  }, [tables, tableFilter]);
  const activeTable: CatalogTable | undefined = useMemo(() => {
    const target = onSelectTable ? selectedTable : (localSelectedTableId ?? selectedTable);
    if (target) {
      const matched = tables.find(
        (t) => t.id === target || `${t.schema_name}.${t.table_name}` === target,
      );
      if (matched) return matched;
    }
    return tables[0];
  }, [tables, onSelectTable, selectedTable, localSelectedTableId]);
  const handleSelectTable = (tbl: CatalogTable) => {
    const tableRef = `${tbl.schema_name}.${tbl.table_name}`;
    setLocalSelectedTableId(tbl.id);
    setAllTablesMode(false);
    onSelectTable?.(tableRef);
  };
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

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const popoverResetKey = `${allTablesMode ? 'all' : (activeTable?.id ?? '')}:${columnFilter}:${String(unsupportedOnly)}`;

  useEffect(() => {
    if (!hasFilteredRef.current) return;
    const timer = window.setTimeout(() => {
      announce(
        `Showing ${formatNumber(filteredColumns.length)} of ${formatNumber(activeColumns.length)} columns`,
      );
    }, FILTER_ANNOUNCE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [announce, filteredColumns.length, activeColumns.length, columnFilter, unsupportedOnly]);

  const tableColumns = useMemo<ColumnDef<CatalogTableFeatures, CatalogColumnRow>[]>(() => {
    const firstColumn: ColumnDef<CatalogTableFeatures, CatalogColumnRow> = allTablesMode
      ? {
          accessorKey: 'tableRef',
          header: 'Table',
          size: 180,
          cell: ({ row }) => (
            <button
              type="button"
              onClick={() => handleSelectTable(row.original.table)}
              title={`Focus ${row.original.tableRef} in schema tree`}
              className="inline-flex max-w-full items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 font-mono text-[11px] font-medium text-indigo-800 hover:bg-indigo-100 transition-colors cursor-pointer"
            >
              <span className="truncate">{row.original.tableRef}</span>
            </button>
          ),
        }
      : {
          accessorKey: 'ordinal',
          header: '#',
          size: 56,
          cell: (info) => (
            <span className="font-mono text-xs text-slate-500">{String(info.getValue())}</span>
          ),
        };

    return [
      firstColumn,
      {
        accessorKey: 'name',
        header: 'Column',
        size: allTablesMode ? 200 : 210,
        cell: (info) => {
          const name = String(info.getValue());
          return (
            <span
              className="block truncate font-mono text-xs font-semibold text-slate-900"
              title={name}
            >
              {name}
            </span>
          );
        },
      },
      {
        id: 'types',
        header: 'Logical / Native Type',
        size: allTablesMode ? 190 : 200,
        cell: ({ row }) => (
          <div className="leading-tight">
            <div className="font-mono text-xs text-slate-900">{row.original.logical_type}</div>
            <div className="font-mono text-[11px] text-slate-500">{row.original.native_type}</div>
          </div>
        ),
      },
      {
        accessorKey: 'nullable',
        header: 'Null',
        size: 72,
        cell: ({ row }) => (
          <span className="text-xs text-slate-600">
            {row.original.is_primary_key ? 'PK' : row.original.nullable ? 'NULL' : 'NOT NULL'}
          </span>
        ),
      },
      {
        accessorKey: 'classification_label',
        header: 'Classification',
        size: 145,
        cell: ({ row }) => {
          const label = row.original.classification_label;
          const rowTableRef = row.original.tableRef;
          if (!rowTableRef) {
            return <ClassificationBadge label={label} />;
          }
          const href = serializeRoute({
            screen: 'classifications',
            params: {
              ...(selection.connectionId ? { connectionId: selection.connectionId } : {}),
              ...(selection.snapshotId ? { snapshotId: selection.snapshotId } : {}),
              table: rowTableRef,
              column: row.original.name,
            },
          });
          return (
            <a
              href={href}
              title={`Review ${rowTableRef}.${row.original.name} in Classification Queue`}
              aria-label={`${formatClassificationLabel(label)}: review ${row.original.name} classification`}
              onClick={(event) => {
                if (isModifiedClick(event)) return;
                if (!onInspectClassification) return;
                event.preventDefault();
                onInspectClassification({
                  connectionId: selection.connectionId,
                  snapshotId: selection.snapshotId,
                  table: rowTableRef,
                  column: row.original.name,
                });
              }}
              className="inline-flex rounded-lg hover:opacity-85 transition-opacity focus-visible:outline-2 focus-visible:outline-solid"
            >
              <ClassificationBadge label={label} />
            </a>
          );
        },
      },
      {
        accessorKey: 'description',
        header: 'Documentation',
        size: 280,
        cell: ({ row }) => {
          const description = row.original.description?.trim();
          if (!description) {
            return <span className="text-xs text-slate-500">—</span>;
          }
          return (
            <DetailPopover
              heading="Documentation"
              content={description}
              ariaLabel={`Documentation for ${row.original.name}`}
              scrollContainerRef={scrollContainerRef}
              resetKey={popoverResetKey}
              triggerClassName="block w-full truncate rounded-xs text-left text-xs text-slate-700 hover:text-slate-900 cursor-pointer"
            >
              {description}
            </DetailPopover>
          );
        },
      },
      {
        accessorKey: 'unsupported_reason',
        header: 'Compatibility',
        size: 150,
        cell: ({ row }) =>
          row.original.unsupported_reason ? (
            <DetailPopover
              heading="Unsupported type"
              content={row.original.unsupported_reason}
              ariaLabel={`Unsupported type details for ${row.original.name}`}
              scrollContainerRef={scrollContainerRef}
              resetKey={popoverResetKey}
              triggerClassName="inline-flex items-center gap-1 rounded-full border border-amber-600 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-900 hover:bg-amber-100 cursor-pointer"
            >
              <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
              Unsupported
            </DetailPopover>
          ) : (
            <span className="text-xs text-emerald-700 font-medium">Supported</span>
          ),
      },
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps -- handleSelectTable only updates state/prop callback
  }, [
    allTablesMode,
    popoverResetKey,
    selection.connectionId,
    selection.snapshotId,
    onInspectClassification,
  ]);

  const reactTable = useTable({
    features: CATALOG_TABLE_FEATURES,
    data: filteredColumns,
    columns: tableColumns,
  });

  const rows = reactTable.getRowModel().rows;

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 52,
    overscan: 8,
    initialRect: { width: 1080, height: 520 },
    observeElementRect: (instance, cb) => {
      const element = instance.scrollElement;
      if (!element) return;
      const emit = () => {
        const rect = element.getBoundingClientRect();
        cb({
          width: rect.width > 0 ? rect.width : 1080,
          height: rect.height > 0 ? rect.height : 520,
        });
      };
      emit();
      if (typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(emit);
      observer.observe(element);
      return () => observer.disconnect();
    },
  });

  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();

  const tablesBySchema = useMemo(() => {
    return filteredTables.reduce<Record<string, CatalogTable[]>>((acc, tbl) => {
      const list = acc[tbl.schema_name] ?? [];
      list.push(tbl);
      acc[tbl.schema_name] = list;
      return acc;
    }, {});
  }, [filteredTables]);

  if (!canReadCatalog) {
    const navigateToScreen = onSelectScreen
      ? onSelectScreen
      : onNavigate
        ? (screen: ScreenId) => {
            onNavigate({ screen, params: {} });
          }
        : undefined;
    return (
      <PermissionGateNotice
        title="Catalog read permission required"
        actionDescription="Browsing schemas, tables, column classifications, and schema changes"
        requiredPermissions={['catalog:read']}
        username={user?.username ?? ''}
        effectivePermissions={user?.permissions ?? []}
        primaryAction={buildDefaultScreenAction(
          'catalog',
          user?.permissions ?? [],
          navigateToScreen,
        )}
      />
    );
  }

  return (
    <div className="space-y-4">
      <StageHandoffBar
        activeStage="catalog"
        completedStages={governanceReadiness.completedStages}
        onSelectStage={handleSelectStage}
        action={
          onNavigate
            ? {
                label: 'Review Classifications',
                onClick: () =>
                  onNavigate({
                    screen: 'classifications',
                    params: {
                      ...(selection.connectionId ? { connectionId: selection.connectionId } : {}),
                      ...(selection.snapshotId ? { snapshotId: selection.snapshotId } : {}),
                    },
                  }),
              }
            : undefined
        }
      />
      <Tabs
        tabs={catalogTabs}
        activeTab={activeView}
        onTabChange={setActiveView}
        ariaLabel="Catalog view"
        className="space-y-4"
        tabListClassName="flex flex-wrap items-center gap-2"
        renderHeader={(tabList) => (
          <div className="rounded-xl border border-slate-200 bg-white px-5 py-3.5 flex flex-wrap items-center justify-between gap-4 shadow-xs">
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
              <SnapshotPicker idPrefix="catalog" value={selection} onChange={onChangeSelection} />
              {activeView === 'changes' && baselineSnapshot && (
                <span
                  data-testid="baseline-snapshot-label"
                  className="inline-flex max-w-full min-w-0 flex-wrap items-center gap-1.5 rounded-md bg-slate-100 px-2.5 py-1 text-xs text-slate-600"
                >
                  Compared to{' '}
                  <span className="min-w-0 break-all font-mono font-semibold text-slate-800">
                    {baselineSnapshot.snapshot_key}
                  </span>
                </span>
              )}
            </div>

            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
              {tabList}

              {activeView === 'tree' && (
                <div className="text-xs text-slate-500">{tables.length} tables discovered</div>
              )}
            </div>
          </div>
        )}
        renderPanel={(tabId) =>
          tabId === 'changes' ? (
            <SchemaChangesPanel
              key={`${selection.connectionId ?? ''}:${selection.snapshotId ?? ''}`}
              connectionId={selection.connectionId}
              snapshotId={selection.snapshotId}
              onOpenPolicy={onOpenPolicy}
              emptyContext={emptyContext}
              onGoToConnections={handleGoToConnections}
            />
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              {/* Schema / Table Tree */}
              <aside
                aria-label="Schema and table tree"
                className="lg:col-span-4 xl:col-span-3 rounded-xl border border-slate-200 bg-white shadow-xs overflow-hidden"
              >
                <div className="border-b border-slate-200 px-4 py-3 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <FolderTree className="h-4 w-4 shrink-0 text-indigo-600" aria-hidden="true" />
                      <h2 className="text-sm font-semibold text-slate-900 truncate">
                        Schemas &amp; Tables
                      </h2>
                    </div>
                    {tables.length > 0 && (
                      <button
                        type="button"
                        aria-pressed={allTablesMode}
                        onClick={() => setAllTablesMode((v) => !v)}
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
                          type="search"
                          aria-label="Filter schemas and tables"
                          value={tableFilter}
                          onChange={(e) => setTableFilter(e.target.value)}
                          placeholder="Search schemas or tables…"
                          className="w-full rounded-md pl-8 pr-2.5 py-1 text-xs"
                        />
                      </div>
                      {tableFilter.trim().length > 0 && (
                        <div
                          data-testid="catalog-table-match-count"
                          className="text-[11px] text-slate-500"
                        >
                          Showing {formatNumber(filteredTables.length)} of{' '}
                          {formatNumber(tables.length)} tables
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="p-3 space-y-3">
                  {!selection.snapshotId ? (
                    emptyContext.kind === 'loading' ? (
                      <div className="px-2 py-4 text-xs text-slate-500">
                        <LoadingStatus>Loading catalog tree…</LoadingStatus>
                      </div>
                    ) : emptyContext.kind === 'no-connections' ||
                      emptyContext.kind === 'no-snapshots' ? (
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
                          canManageConnections && handleGoToConnections
                            ? {
                                label: 'Go to Connections & Snapshots',
                                onClick: handleGoToConnections,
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
                      isLoading={catalogQuery.isLoading}
                      error={catalogQuery.error}
                      isEmpty={tables.length === 0}
                      onRetry={() => void catalogQuery.refetch()}
                      isRetrying={catalogQuery.isFetching}
                      loadingLabel="Loading catalog tree…"
                      loadingClassName="px-2 py-4 text-xs"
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
                        <div className="px-2 py-4 text-xs text-slate-500">
                          No tables match &ldquo;{tableFilter.trim()}&rdquo;.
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
                                return (
                                  <li key={tbl.id}>
                                    <button
                                      type="button"
                                      aria-pressed={isSelected}
                                      onClick={() => handleSelectTable(tbl)}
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
                                      <UnsupportedCount table={tbl} />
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

              {/* Virtualized Column Grid */}
              <section
                aria-labelledby="column-grid-heading"
                className="lg:col-span-8 xl:col-span-9 rounded-xl border border-slate-200 bg-white shadow-xs flex flex-col overflow-hidden"
              >
                <div className="border-b border-slate-200 px-5 py-4 space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <h2
                        id="column-grid-heading"
                        className="text-base font-semibold text-slate-900"
                      >
                        {allTablesMode
                          ? 'All Tables'
                          : activeTable
                            ? `${activeTable.schema_name}.${activeTable.table_name}`
                            : 'Select a table'}
                      </h2>
                      {allTablesMode ? (
                        <p className="text-xs text-slate-600 mt-0.5">
                          Searching columns across {formatNumber(tables.length)}{' '}
                          {tables.length === 1 ? 'table' : 'tables'}. Click a table badge to focus
                          it in the schema tree.
                        </p>
                      ) : (
                        activeTable && (
                          <p className="text-xs text-slate-600 mt-0.5">
                            {activeTable.description ? `${activeTable.description} · ` : ''}PK:{' '}
                            <span className="font-mono">
                              {activeTable.primary_key.length > 0
                                ? activeTable.primary_key.join(', ')
                                : '—'}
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

                    <div className="text-xs font-medium text-slate-600 bg-slate-100 rounded-md px-2.5 py-1">
                      Showing {formatNumber(filteredColumns.length)} of{' '}
                      {formatNumber(activeColumns.length)} columns
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    <div className="relative flex-1 min-w-0 w-full sm:w-auto sm:min-w-[220px]">
                      <Search
                        className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400"
                        aria-hidden="true"
                      />
                      <TextInput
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
                    aria-colcount={tableColumns.length}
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
                        {reactTable.getHeaderGroups()[0]?.headers.map((header, colIndex) => {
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

                    {catalogQuery.isLoading ? (
                      <div role="rowgroup">
                        <div role="row" aria-rowindex={2}>
                          <div
                            role="cell"
                            aria-colindex={1}
                            aria-colspan={tableColumns.length}
                            className="px-5 py-8 text-sm text-slate-500"
                          >
                            <LoadingStatus>Loading columns…</LoadingStatus>
                          </div>
                        </div>
                      </div>
                    ) : catalogQuery.error ? (
                      <div role="rowgroup">
                        <div role="row" aria-rowindex={2}>
                          <div
                            role="cell"
                            aria-colindex={1}
                            aria-colspan={tableColumns.length}
                            className="px-5 py-8 text-sm text-rose-700"
                          >
                            Unable to display columns because the catalog failed to load. Use Retry
                            in the schema panel to try again.
                          </div>
                        </div>
                      </div>
                    ) : !selection.snapshotId ? (
                      <div role="rowgroup">
                        <div role="row" aria-rowindex={2}>
                          <div
                            role="cell"
                            aria-colindex={1}
                            aria-colspan={tableColumns.length}
                            className="px-5 py-8 text-sm text-slate-500"
                          >
                            {emptyContext.kind === 'loading' ? (
                              <LoadingStatus>Loading columns…</LoadingStatus>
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
                    ) : tables.length === 0 ? (
                      <div role="rowgroup">
                        <div role="row" aria-rowindex={2}>
                          <div
                            role="cell"
                            aria-colindex={1}
                            aria-colspan={tableColumns.length}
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
                            aria-colspan={tableColumns.length}
                            className="px-5 py-8 text-sm text-slate-500"
                          >
                            No columns match the current filter.
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div
                        role="rowgroup"
                        style={{ height: `${totalHeight}px`, position: 'relative' }}
                      >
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
              </section>
            </div>
          )
        }
      />
    </div>
  );
}

function UnsupportedCount({ table }: { table: CatalogTable }) {
  const count = table.columns.filter((c: CatalogColumn) => c.unsupported_reason).length;
  if (count === 0) return null;
  return (
    <div className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium text-amber-800">
      <AlertTriangle className="h-3 w-3" aria-hidden="true" />
      {count} unsupported
    </div>
  );
}
