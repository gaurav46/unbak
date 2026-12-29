import { createContext, useContext, type RefObject } from 'react';
import { columnSizingFeature, tableFeatures, type ColumnDef } from '@tanstack/react-table';
import { TriangleExclamationPoint } from 'lucide-react';
import type { CatalogColumn, CatalogTable } from '../api/types';
import { DetailPopover, type DetailPopoverProps } from '../components/DetailPopover';
import { ClassificationBadge } from '../components/StatusBadge';
import { formatClassificationLabel } from '../lib/presentation';
import { isModifiedClick, serializeRoute } from '../lib/router';

export const CATALOG_TABLE_FEATURES = tableFeatures({
  columnSizingFeature,
});
export type CatalogTableFeatures = typeof CATALOG_TABLE_FEATURES;

export interface CatalogColumnRow extends CatalogColumn {
  table: CatalogTable;
  tableRef: string;
}

export const PopoverResetKeyContext = createContext('');
export const ScrollContainerRefContext = createContext<
  RefObject<HTMLDivElement | null> | undefined
>(undefined);

function CatalogDetailPopover(props: Omit<DetailPopoverProps, 'resetKey' | 'scrollContainerRef'>) {
  const resetKey = useContext(PopoverResetKeyContext);
  const scrollContainerRef = useContext(ScrollContainerRefContext);
  return <DetailPopover {...props} resetKey={resetKey} scrollContainerRef={scrollContainerRef} />;
}

export interface BuildCatalogTableColumnsOptions {
  allTablesMode: boolean;
  connectionId: string | null;
  snapshotId: string | null;
  onSelectTable: (table: CatalogTable) => void;
  onInspectClassification?: (target: {
    connectionId: string | null;
    snapshotId: string | null;
    table: string;
    column: string;
  }) => void;
}

export function buildCatalogTableColumns({
  allTablesMode,
  connectionId,
  snapshotId,
  onSelectTable,
  onInspectClassification,
}: BuildCatalogTableColumnsOptions): ColumnDef<CatalogTableFeatures, CatalogColumnRow>[] {
  const firstColumn: ColumnDef<CatalogTableFeatures, CatalogColumnRow> = allTablesMode
    ? {
        accessorKey: 'tableRef',
        header: 'Table',
        size: 180,
        cell: ({ row }) => (
          <button
            type="button"
            onClick={() => onSelectTable(row.original.table)}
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
          <CatalogDetailPopover
            heading="Column name"
            content={name}
            ariaLabel={`Column name ${name}`}
            contentMonospace
            triggerClassName="block w-full truncate rounded-xs text-left font-mono text-xs font-semibold text-slate-900 hover:text-indigo-700 cursor-pointer"
          >
            {name}
          </CatalogDetailPopover>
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
            ...(connectionId ? { connectionId } : {}),
            ...(snapshotId ? { snapshotId } : {}),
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
                connectionId,
                snapshotId,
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
          <CatalogDetailPopover
            heading="Documentation"
            content={description}
            ariaLabel={`Documentation for ${row.original.name}`}
            triggerClassName="block w-full truncate rounded-xs text-left text-xs text-slate-700 hover:text-slate-900 cursor-pointer"
          >
            {description}
          </CatalogDetailPopover>
        );
      },
    },
    {
      accessorKey: 'unsupported_reason',
      header: 'Compatibility',
      size: 150,
      cell: ({ row }) =>
        row.original.unsupported_reason ? (
          <CatalogDetailPopover
            heading="Unsupported type"
            content={row.original.unsupported_reason}
            ariaLabel={`Unsupported type details for ${row.original.name}`}
            triggerClassName="inline-flex items-center gap-1 rounded-full border border-amber-600 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-900 hover:bg-amber-100 cursor-pointer"
          >
            <TriangleExclamationPoint className="h-3 w-3 shrink-0" aria-hidden="true" />
            Unsupported
          </CatalogDetailPopover>
        ) : (
          <span className="text-xs text-emerald-700 font-medium">Supported</span>
        ),
    },
  ];
}
