import { memo } from 'react';
import { LinkHorizontal, Pencil, TriangleExclamationPoint } from 'lucide-react';
import type { ColumnAction, ColumnPreviewResult, PolicyColumnRule, PreviewRow } from '../api/types';
import { getColumnLinkGroup } from '../lib/transformParams';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ScrollableRegion } from './ScrollableRegion';

export type PreviewDisplayMode = 'preview' | 'source';

export interface TablePreviewGridProps {
  tableRef: string;
  columns: readonly PolicyColumnRule[];
  rows: readonly PreviewRow[];
  columnResultByName: ReadonlyMap<string, ColumnPreviewResult>;
  displayMode: PreviewDisplayMode;
  showDiff: boolean;
  selectedColumn: string | null;
  highlightedColumnSet: ReadonlySet<string>;
  onSelectColumn: (columnName: string, triggerElement: HTMLButtonElement) => void;
}

interface TablePreviewRowProps {
  row: PreviewRow;
  columns: readonly PolicyColumnRule[];
  displayMode: PreviewDisplayMode;
  showDiff: boolean;
  selectedColumn: string | null;
  highlightedColumnSet: ReadonlySet<string>;
}

function actionBadgeTone(action: ColumnAction): string {
  switch (action) {
    case 'keep':
      return 'border-slate-200 bg-slate-100 text-slate-700';
    case 'drop':
    case 'null':
      return 'border-rose-200 bg-rose-50 text-rose-800';
    case 'tokenize':
    case 'integer_key':
      return 'border-indigo-200 bg-indigo-50 text-indigo-800';
    case 'fake':
      return 'border-violet-200 bg-violet-50 text-violet-800';
    case 'continuous':
      return 'border-emerald-200 bg-emerald-50 text-emerald-800';
    case 'redact':
    case 'generalize':
    case 'date_shift':
    case 'json_mask':
    case 'xml_mask':
    case 'html_mask':
    case 'csv_mask':
      return 'border-sky-200 bg-sky-50 text-sky-800';
    default:
      return 'border-slate-200 bg-slate-100 text-slate-700';
  }
}

const TablePreviewRow = memo(function TablePreviewRow({
  row,
  columns,
  displayMode,
  showDiff,
  selectedColumn,
  highlightedColumnSet,
}: TablePreviewRowProps) {
  return (
    <tr
      data-testid={`table-preview-row-${row.row_index}`}
      className={
        row.excluded ? 'bg-rose-50/40 text-slate-400 line-through' : 'hover:bg-slate-50/70'
      }
    >
      <td className="sticky left-0 z-10 border-r border-slate-200 bg-white px-2.5 py-2 text-center font-mono text-[11px] text-slate-500">
        <div className="flex flex-col items-center gap-0.5">
          <span>{row.row_index + 1}</span>
          {row.excluded && (
            <span className="rounded bg-rose-100 px-1 py-0.25 text-[9px] font-semibold uppercase text-rose-700 no-underline">
              excl
            </span>
          )}
        </div>
      </td>
      {columns.map((col) => {
        const hasCell = Object.hasOwn(row.cells, col.column);
        const cell = hasCell ? row.cells[col.column] : undefined;
        const isUnavailable = cell === undefined;
        const isSelected = selectedColumn === col.column;
        const isLinkedHighlight = highlightedColumnSet.has(col.column);
        const rawInput = cell?.input ?? null;
        const rawOutput = cell?.output ?? null;
        const changed =
          displayMode === 'preview' && !isUnavailable && (cell.dropped || rawInput !== rawOutput);

        const cellBg =
          showDiff && changed
            ? 'bg-indigo-50/60'
            : isSelected
              ? 'bg-indigo-50/25'
              : isLinkedHighlight
                ? col.action === 'continuous'
                  ? 'bg-emerald-50/25'
                  : 'bg-violet-50/25'
                : '';

        return (
          <td
            key={col.column}
            className={`max-w-[240px] border-r border-slate-100 px-3 py-2 font-mono text-xs last:border-r-0 ${cellBg}`}
            title={
              isUnavailable
                ? 'Preview unavailable for this column'
                : displayMode === 'source'
                  ? (rawInput ?? 'NULL')
                  : cell.dropped
                    ? 'dropped'
                    : (rawOutput ?? 'NULL')
            }
          >
            {isUnavailable ? (
              <span
                data-testid={`table-preview-cell-unavailable-${row.row_index}-${col.column}`}
                className="italic text-slate-600"
              >
                Unavailable
              </span>
            ) : displayMode === 'source' ? (
              rawInput === null ? (
                <span className="italic text-slate-400">NULL</span>
              ) : (
                <span className="block truncate text-slate-700">{rawInput}</span>
              )
            ) : cell.dropped ? (
              <span className="inline-flex rounded bg-rose-50 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700">
                dropped
              </span>
            ) : rawOutput === null ? (
              <span className="italic text-slate-400">NULL</span>
            ) : (
              <div className="space-y-0.5">
                <span
                  className={`block truncate ${
                    changed ? 'font-medium text-indigo-900' : 'text-slate-700'
                  }`}
                >
                  {rawOutput}
                </span>
                {showDiff && changed && rawInput !== null && (
                  <span className="block truncate text-[10px] text-slate-500 line-through">
                    {rawInput}
                  </span>
                )}
                {cell.overridden && (
                  <span className="inline-flex rounded bg-amber-100 px-1 py-0.25 text-[9px] font-semibold text-amber-900">
                    when override
                  </span>
                )}
              </div>
            )}
          </td>
        );
      })}
    </tr>
  );
});

export const TablePreviewGrid = memo(function TablePreviewGrid({
  tableRef,
  columns,
  rows,
  columnResultByName,
  displayMode,
  showDiff,
  selectedColumn,
  highlightedColumnSet,
  onSelectColumn,
}: TablePreviewGridProps) {
  return (
    <ScrollableRegion
      axis="x"
      ariaLabel={`Row-aligned table preview for ${tableRef}`}
      className="rounded-lg border border-slate-200"
    >
      <table
        data-testid="table-preview-grid"
        aria-label={`Table preview for ${tableRef}`}
        className="w-full border-collapse text-left text-xs"
      >
        <thead>
          <tr className="border-b border-slate-200 bg-slate-50">
            <th
              scope="col"
              className="sticky left-0 z-10 w-10 border-r border-slate-200 bg-slate-50 px-2.5 py-2 text-center font-mono text-[11px] font-semibold text-slate-500"
            >
              #
            </th>
            {columns.map((col) => {
              const isSelected = selectedColumn === col.column;
              const isLinkedHighlight = highlightedColumnSet.has(col.column);
              const colResult = columnResultByName.get(col.column);
              const hasWarnings = (colResult?.warnings.length ?? 0) > 0;
              const linkGroup = getColumnLinkGroup(col);
              const trimmedOutputName = col.action !== 'drop' ? col.output_name?.trim() : undefined;
              const outputAlias =
                trimmedOutputName &&
                trimmedOutputName.length > 0 &&
                trimmedOutputName !== col.column
                  ? trimmedOutputName
                  : undefined;
              const primaryColumnName = outputAlias ?? col.column;
              const headerTitle = outputAlias
                ? `${outputAlias} (source: ${col.column})`
                : col.column;

              return (
                <th
                  key={col.column}
                  scope="col"
                  className={`min-w-[148px] border-r border-slate-200/80 p-0 align-top last:border-r-0 ${
                    isSelected
                      ? 'bg-indigo-50/90'
                      : isLinkedHighlight
                        ? col.action === 'continuous'
                          ? 'bg-emerald-50/70'
                          : 'bg-violet-50/70'
                        : ''
                  }`}
                >
                  <button
                    type="button"
                    data-testid={`table-preview-col-header-${col.column}`}
                    aria-pressed={isSelected}
                    onClick={(event) => onSelectColumn(col.column, event.currentTarget)}
                    className={`flex w-full flex-col gap-1 px-3 py-2 text-left transition-colors hover:bg-indigo-50/60 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-indigo-600 ${
                      isSelected ? 'border-b-2 border-indigo-600' : ''
                    }`}
                  >
                    <span className="flex items-center justify-between gap-1.5">
                      <span
                        className={`truncate font-mono text-xs font-semibold ${
                          isSelected ? 'text-indigo-900' : 'text-slate-900'
                        }`}
                        title={headerTitle}
                      >
                        {primaryColumnName}
                      </span>
                      <span className="inline-flex shrink-0 items-center gap-1">
                        {hasWarnings && (
                          <TriangleExclamationPoint
                            className="h-3 w-3 text-amber-600"
                            aria-label="Has warnings"
                          />
                        )}
                        <Pencil
                          className={`h-3 w-3 ${isSelected ? 'text-indigo-600' : 'text-slate-400'}`}
                          aria-hidden="true"
                        />
                      </span>
                    </span>
                    {outputAlias && (
                      <span
                        className="truncate font-mono text-[10px] font-normal text-slate-600"
                        title={headerTitle}
                      >
                        from {col.column}
                      </span>
                    )}
                    <span className="flex flex-wrap items-center gap-1">
                      <span
                        data-testid={`table-preview-col-action-${col.column}`}
                        className={`inline-flex items-center rounded border px-1.5 py-0.25 font-mono text-[10px] font-semibold ${actionBadgeTone(
                          col.action,
                        )}`}
                      >
                        {col.action}
                      </span>
                      {linkGroup && (
                        <span
                          data-testid={`table-preview-col-link-group-${col.column}`}
                          className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.25 font-mono text-[10px] font-medium ${
                            linkGroup.action === 'continuous'
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-violet-100 text-violet-800'
                          }`}
                        >
                          <LinkHorizontal className="h-2.5 w-2.5" aria-hidden="true" />
                          {linkGroup.name}
                        </span>
                      )}
                    </span>
                  </button>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {rows.length === 0 ? (
            <tr>
              <td
                colSpan={columns.length + 1}
                data-testid="table-preview-no-matching-rows"
                className="px-4 py-8 text-center text-xs text-slate-500"
              >
                No cached rows match the current filter predicate.
              </td>
            </tr>
          ) : (
            rows.map((row) => (
              <TablePreviewRow
                key={row.row_index}
                row={row}
                columns={columns}
                displayMode={displayMode}
                showDiff={showDiff}
                selectedColumn={selectedColumn}
                highlightedColumnSet={highlightedColumnSet}
              />
            ))
          )}
        </tbody>
      </table>
      <LiveStatusRegion
        variant="inline"
        className="sr-only"
        message={rows.length === 0 ? 'No cached rows match the current filter predicate.' : null}
      />
    </ScrollableRegion>
  );
});
