import { useCallback, useMemo, useState } from 'react';
import { FolderTree, GitCompareArrows } from 'lucide-react';
import { useCatalog, useConnections, useSchemaChanges, useSnapshots } from '../api/hooks';
import type { CatalogTable } from '../api/types';
import { PermissionGateNotice } from '../components/PermissionGateNotice';
import { SchemaChangesPanel, type CatalogEmptyContext } from '../components/SchemaChangesPanel';
import {
  SnapshotPicker,
  type SnapshotChangeOptions,
  type SnapshotSelection,
} from '../components/SnapshotPicker';
import { StageHandoffBar } from '../components/StageHandoffBar';
import { Tabs, type TabItem } from '../components/Tabs';
import { useSession } from '../context/SessionContext';
import { resolveStageSelectHandler, useGovernanceStageReadiness } from '../lib/governanceStages';
import type { AppRoute, CatalogView } from '../lib/router';
import { buildDefaultScreenAction } from '../lib/screenAccess';
import type { ScreenId } from '../lib/screenMeta';
import { CatalogColumnPanel } from './CatalogColumnPanel';
import { CatalogSchemaSidebar, computeUnsupportedCountByTableId } from './CatalogSchemaSidebar';

export const FILTER_ANNOUNCE_DEBOUNCE_MS = 300;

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

  const emptyContext: CatalogEmptyContext = useMemo(() => {
    if (
      connectionsQuery.isLoading ||
      (Boolean(selection.connectionId) && snapshotsQuery.isLoading)
    ) {
      return { kind: 'loading' };
    }
    if (connectionsQuery.error || snapshotsQuery.error) {
      return { kind: 'error' };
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
    connectionsQuery.error,
    connectionsQuery.isSuccess,
    connectionsQuery.data,
    selection.connectionId,
    snapshotsQuery.isLoading,
    snapshotsQuery.error,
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

  const tables = useMemo(() => catalogQuery.data?.tables ?? [], [catalogQuery.data]);
  const unsupportedCountByTableId = useMemo(
    () => computeUnsupportedCountByTableId(tables),
    [tables],
  );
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

  const handleSelectTable = useCallback(
    (tbl: CatalogTable) => {
      const tableRef = `${tbl.schema_name}.${tbl.table_name}`;
      setLocalSelectedTableId(tbl.id);
      setAllTablesMode(false);
      onSelectTable?.(tableRef);
    },
    [onSelectTable],
  );

  const handleToggleAllTablesMode = useCallback(() => {
    setAllTablesMode((v) => !v);
  }, []);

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

              {activeView === 'tree' && Boolean(selection.snapshotId) && catalogQuery.isSuccess && (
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
              <CatalogSchemaSidebar
                snapshotId={selection.snapshotId}
                tables={tables}
                filteredTables={filteredTables}
                tablesBySchema={tablesBySchema}
                unsupportedCountByTableId={unsupportedCountByTableId}
                activeTable={activeTable}
                allTablesMode={allTablesMode}
                onToggleAllTablesMode={handleToggleAllTablesMode}
                tableFilter={tableFilter}
                onChangeTableFilter={setTableFilter}
                onSelectTable={handleSelectTable}
                isLoading={catalogQuery.isLoading}
                error={catalogQuery.error}
                isFetching={catalogQuery.isFetching}
                onRetry={() => void catalogQuery.refetch()}
                emptyContext={emptyContext}
                canManageConnections={canManageConnections}
                onGoToConnections={handleGoToConnections}
                announceDebounceMs={FILTER_ANNOUNCE_DEBOUNCE_MS}
              />

              {/* Virtualized Column Grid */}
              <CatalogColumnPanel
                key={`${selection.snapshotId ?? ''}:${activeTable?.id ?? ''}:${String(allTablesMode)}`}
                selection={selection}
                tables={tables}
                activeTable={activeTable}
                allTablesMode={allTablesMode}
                isLoading={catalogQuery.isLoading}
                error={catalogQuery.error}
                isRetrying={catalogQuery.isFetching}
                onRetry={() => void catalogQuery.refetch()}
                announceDebounceMs={FILTER_ANNOUNCE_DEBOUNCE_MS}
                emptyContext={emptyContext}
                canManageConnections={canManageConnections}
                onSelectTable={handleSelectTable}
                onInspectClassification={onInspectClassification}
              />
            </div>
          )
        }
      />
    </div>
  );
}
