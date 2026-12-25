import { useRef, type ReactNode, type RefObject } from 'react';
import { useVirtualizer, type Rect } from '@tanstack/react-virtual';
import { KeyRound, Lock, Search } from 'lucide-react';
import type {
  ClassificationLabel,
  ColumnAction,
  PolicyColumnRule,
  PolicyEnvironment,
  SchemaChange,
  SecretRef,
  TransformPresetRecord,
} from '../api/types';
import { Checkbox, Select, TextInput } from '../components/FormControls';
import { SchemaDriftInlineBadge } from '../components/SchemaChangesPanel';
import { ScrollableRegion } from '../components/ScrollableRegion';
import { SimilarColumnsPopover } from '../components/SimilarColumnsPopover';
import { ClassificationBadge } from '../components/StatusBadge';
import type { RowSimilarityInfo } from '../lib/columnSimilarity';
import {
  asLabel,
  DENIED_ACTION_FILTER,
  UNCLASSIFIED_FILTER,
  type ActionFilterValue,
  type AllowStateFilter,
  type ClassificationFilterValue,
} from '../lib/policyColumnRows';
import { POLICY_CLASSIFICATION_LABELS, POLICY_COLUMN_ACTIONS } from '../lib/policyJson';
import { formatClassificationLabel } from '../lib/presentation';
import {
  actionSupportsKeyName,
  applyRuleActionChange,
  summarizeColumnParams,
} from '../lib/transformParams';
import { observeElementRectWithFallback } from '../lib/virtualizer';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';

export function defaultColumnAction(
  label: ClassificationLabel | null,
  environment: PolicyEnvironment,
): ColumnAction {
  if (environment === 'lower-env') {
    if (label === 'phi.direct' || label === 'free_text_possible_phi') return 'redact';
    if (label === 'secret') return 'null';
  }
  return 'keep';
}

interface PolicyColumnFilterBarProps {
  leadingControls?: ReactNode;
  classificationFilter: ClassificationFilterValue;
  onChangeClassificationFilter: (next: ClassificationFilterValue) => void;
  allowStateFilter: AllowStateFilter;
  onChangeAllowStateFilter: (next: AllowStateFilter) => void;
  actionFilter: ActionFilterValue;
  onChangeActionFilter: (next: ActionFilterValue) => void;
  afterSelectsControls?: ReactNode;
  hasActiveFilters: boolean;
  onClearFilters: () => void;
  clearFocusReturnRef?: RefObject<HTMLElement | null>;
  onOpenKeys?: () => void;
}

export function PolicyColumnFilterBar({
  leadingControls,
  classificationFilter,
  onChangeClassificationFilter,
  allowStateFilter,
  onChangeAllowStateFilter,
  actionFilter,
  onChangeActionFilter,
  afterSelectsControls,
  hasActiveFilters,
  onClearFilters,
  clearFocusReturnRef,
  onOpenKeys,
}: PolicyColumnFilterBarProps) {
  const defaultClearFocusRef = useRef<HTMLSelectElement | null>(null);
  const armClearFocusRestore = useDismissFocusRestore({
    isVisible: hasActiveFilters,
    returnFocusRef: clearFocusReturnRef ?? defaultClearFocusRef,
  });

  const handleClearFilters = () => {
    armClearFocusRestore();
    onClearFilters();
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      {leadingControls}
      <Select
        ref={defaultClearFocusRef}
        aria-label="Filter by classification"
        value={classificationFilter}
        onChange={(e) => onChangeClassificationFilter(e.target.value as ClassificationFilterValue)}
        className="rounded-md px-2 py-1 text-xs"
      >
        <option value="">All classifications</option>
        <option value={UNCLASSIFIED_FILTER}>Unclassified</option>
        {POLICY_CLASSIFICATION_LABELS.map((l) => (
          <option key={l} value={l}>
            {formatClassificationLabel(l)}
          </option>
        ))}
      </Select>
      <Select
        aria-label="Filter by allow state"
        value={allowStateFilter}
        onChange={(e) => onChangeAllowStateFilter(e.target.value as AllowStateFilter)}
        className="rounded-md px-2 py-1 text-xs"
      >
        <option value="all">All states</option>
        <option value="allowed">Allowed</option>
        <option value="denied">Denied</option>
      </Select>
      <Select
        aria-label="Filter by action"
        value={actionFilter}
        onChange={(e) => onChangeActionFilter(e.target.value as ActionFilterValue)}
        className="rounded-md px-2 py-1 text-xs"
      >
        <option value="">All actions</option>
        <option value={DENIED_ACTION_FILTER}>Denied (excluded)</option>
        {POLICY_COLUMN_ACTIONS.map((a) => (
          <option key={a} value={a}>
            {a}
          </option>
        ))}
      </Select>
      {afterSelectsControls}
      {hasActiveFilters && (
        <button
          type="button"
          onClick={handleClearFilters}
          className="text-xs font-medium text-indigo-800 hover:underline px-1 py-1"
        >
          Clear filters
        </button>
      )}
      {onOpenKeys && (
        <button
          type="button"
          onClick={onOpenKeys}
          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-50 whitespace-nowrap"
        >
          <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
          Manage keys
        </button>
      )}
    </div>
  );
}

export interface PolicyColumnGridRow {
  rowKey: string;
  tableKey: string;
  name: string;
  ariaLabelName: string;
  catalogLabel: string | null;
  rule: PolicyColumnRule | undefined;
  drift?: SchemaChange;
  tableIncluded: boolean;
  tablePreserved?: boolean;
  selected: boolean;
  isPreviewing: boolean;
  isConfiguring: boolean;
  allowDisabledTitle?: string;
  similarity?: RowSimilarityInfo;
}

interface PolicyColumnGridProps {
  scrollContainerTestId: string;
  scrollContainerAriaLabel: string;
  scrollContainerClassName: string;
  tableAriaLabelledBy: string;
  rowCount: number;
  estimateRowHeight: number;
  initialRect: Rect;
  overscan?: number;
  getRow: (index: number) => PolicyColumnGridRow | undefined;
  allVisibleSelected: boolean;
  someVisibleSelected: boolean;
  onToggleSelectAllVisible: () => void;
  editable: boolean;
  parametersDisabled?: boolean;
  environment: PolicyEnvironment;
  canPreview: boolean;
  presetsById: ReadonlyMap<string, TransformPresetRecord>;
  tableColumn?: { onSelectTable: (tableKey: string) => void };
  keyNameColumn?: { canReadKeys: boolean; tokenizationKeys: readonly SecretRef[] };
  onToggleSelectRow: (rowKey: string) => void;
  onSetColumn: (tableKey: string, columnName: string, next: PolicyColumnRule | null) => void;
  onPatchColumn: (tableKey: string, columnName: string, patch: Partial<PolicyColumnRule>) => void;
  onConfigureColumn?: (tableKey: string, columnName: string, trigger: HTMLButtonElement) => void;
  onPreviewColumn?: (tableKey: string, columnName: string) => void;
  onFilterSimilarColumns?: (similarity: RowSimilarityInfo) => void;
}

const GRID_LAYOUTS = {
  single: {
    preview: {
      minWidthClass: 'min-w-[718px]',
      gridColsClass: 'grid-cols-[36px_48px_minmax(130px,1fr)_136px_112px_168px_64px]',
    },
    plain: {
      minWidthClass: 'min-w-[654px]',
      gridColsClass: 'grid-cols-[36px_48px_minmax(130px,1fr)_136px_112px_168px]',
    },
  },
  crossTable: {
    preview: {
      minWidthClass: 'min-w-[1042px]',
      gridColsClass: 'grid-cols-[36px_48px_180px_minmax(130px,1fr)_136px_112px_144px_168px_64px]',
    },
    plain: {
      minWidthClass: 'min-w-[978px]',
      gridColsClass: 'grid-cols-[36px_48px_180px_minmax(130px,1fr)_136px_112px_144px_168px]',
    },
  },
} as const;

export function PolicyColumnGrid({
  scrollContainerTestId,
  scrollContainerAriaLabel,
  scrollContainerClassName,
  tableAriaLabelledBy,
  rowCount,
  estimateRowHeight,
  initialRect,
  overscan = 8,
  getRow,
  allVisibleSelected,
  someVisibleSelected,
  onToggleSelectAllVisible,
  editable,
  parametersDisabled = false,
  environment,
  canPreview,
  presetsById,
  tableColumn,
  keyNameColumn,
  onToggleSelectRow,
  onSetColumn,
  onPatchColumn,
  onConfigureColumn,
  onPreviewColumn,
  onFilterSimilarColumns,
}: PolicyColumnGridProps) {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => estimateRowHeight,
    overscan,
    initialRect,
    observeElementRect: observeElementRectWithFallback,
  });

  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();

  const hasTableColumn = Boolean(tableColumn);
  const hasKeyNameColumn = Boolean(keyNameColumn);
  const layoutGroup =
    hasTableColumn || hasKeyNameColumn ? GRID_LAYOUTS.crossTable : GRID_LAYOUTS.single;
  const { minWidthClass, gridColsClass } = canPreview ? layoutGroup.preview : layoutGroup.plain;

  const tableColIndex = 3;
  const columnColIndex = hasTableColumn ? 4 : 3;
  const classificationColIndex = columnColIndex + 1;
  const actionColIndex = classificationColIndex + 1;
  const keyNameColIndex = actionColIndex + 1;
  const parametersColIndex = hasKeyNameColumn ? keyNameColIndex + 1 : actionColIndex + 1;
  const previewColIndex = parametersColIndex + 1;
  const colCount = canPreview ? previewColIndex : parametersColIndex;

  return (
    <ScrollableRegion
      ref={scrollContainerRef}
      axis="both"
      data-testid={scrollContainerTestId}
      ariaLabel={scrollContainerAriaLabel}
      className={scrollContainerClassName}
    >
      <div
        role="table"
        aria-labelledby={tableAriaLabelledBy}
        aria-rowcount={rowCount > 0 ? rowCount + 1 : 2}
        aria-colcount={colCount}
        className={`${minWidthClass} text-left text-xs`}
      >
        <div role="rowgroup" className="sticky top-0 z-10">
          <div
            role="row"
            aria-rowindex={1}
            className={`grid ${gridColsClass} items-center border-b border-slate-200 bg-slate-50 px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500`}
          >
            <div role="columnheader" aria-colindex={1}>
              <Checkbox
                ref={(el) => {
                  if (el) el.indeterminate = someVisibleSelected;
                }}
                aria-label="Select all visible columns"
                checked={allVisibleSelected}
                disabled={rowCount === 0}
                onChange={onToggleSelectAllVisible}
              />
            </div>
            <div role="columnheader" aria-colindex={2}>
              Allow
            </div>
            {hasTableColumn && (
              <div role="columnheader" aria-colindex={tableColIndex}>
                Table
              </div>
            )}
            <div role="columnheader" aria-colindex={columnColIndex}>
              Column
            </div>
            <div role="columnheader" aria-colindex={classificationColIndex}>
              Classification
            </div>
            <div role="columnheader" aria-colindex={actionColIndex}>
              Action
            </div>
            {hasKeyNameColumn && (
              <div role="columnheader" aria-colindex={keyNameColIndex}>
                Key name
              </div>
            )}
            <div role="columnheader" aria-colindex={parametersColIndex}>
              Parameters
            </div>
            {canPreview && (
              <div role="columnheader" aria-colindex={previewColIndex} className="text-center">
                Preview
              </div>
            )}
          </div>
        </div>

        {rowCount === 0 ? (
          <div role="rowgroup">
            <div role="row" aria-rowindex={2}>
              <div
                role="cell"
                aria-colindex={1}
                aria-colspan={colCount}
                className="px-4 py-8 text-xs text-slate-500"
              >
                No columns match the current filter.
              </div>
            </div>
          </div>
        ) : (
          <div role="rowgroup" style={{ height: `${totalHeight}px`, position: 'relative' }}>
            {virtualRows.map((virtualRow) => {
              const row = getRow(virtualRow.index);
              if (!row) return null;
              const {
                rowKey,
                tableKey: tKey,
                name,
                ariaLabelName,
                catalogLabel,
                rule: col,
                drift,
                tableIncluded,
                tablePreserved,
                selected,
                isPreviewing,
                isConfiguring,
                allowDisabledTitle,
                similarity,
              } = row;
              const isRowPreserved = Boolean(tablePreserved);
              const rowEditable = editable && !isRowPreserved;
              const rowParametersDisabled = parametersDisabled || isRowPreserved;
              const preservedControlTitle = isRowPreserved
                ? `${tKey} is in Preserve destination mode. Saved column rules are read-only until you switch table mode.`
                : undefined;
              return (
                <div
                  key={rowKey}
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
                  className={`grid ${gridColsClass} items-center border-b border-slate-100 px-3 ${
                    selected || isPreviewing || isConfiguring
                      ? 'bg-indigo-50/70'
                      : isRowPreserved
                        ? 'bg-slate-50/70 hover:bg-slate-100/70'
                        : 'hover:bg-slate-50/90'
                  }`}
                >
                  <div role="cell" aria-colindex={1}>
                    <Checkbox
                      aria-label={`Select column ${ariaLabelName}`}
                      checked={selected}
                      onChange={() => onToggleSelectRow(rowKey)}
                    />
                  </div>
                  <div role="cell" aria-colindex={2}>
                    <Checkbox
                      aria-label={`Allow column ${ariaLabelName}`}
                      checked={Boolean(col)}
                      disabled={!rowEditable || !tableIncluded}
                      title={allowDisabledTitle ?? preservedControlTitle}
                      onChange={(e) => {
                        const label = asLabel(catalogLabel);
                        onSetColumn(
                          tKey,
                          name,
                          e.target.checked
                            ? {
                                column: name,
                                action: defaultColumnAction(label, environment),
                                classification: label,
                              }
                            : null,
                        );
                      }}
                    />
                  </div>
                  {tableColumn && (
                    <div
                      role="cell"
                      aria-colindex={tableColIndex}
                      className="pr-2 min-w-0 flex items-center gap-1"
                    >
                      <button
                        type="button"
                        onClick={() => tableColumn.onSelectTable(tKey)}
                        title={`Open ${tKey} table rules`}
                        className={`truncate font-mono text-[11px] font-medium hover:underline cursor-pointer ${
                          isRowPreserved ? 'text-slate-600' : 'text-indigo-800'
                        }`}
                      >
                        {tKey}
                      </button>
                      {isRowPreserved && (
                        <span
                          title={preservedControlTitle}
                          className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-sky-200 bg-sky-100 px-1.5 py-0.5 text-[10px] font-semibold text-sky-900"
                        >
                          <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                          Preserved
                        </span>
                      )}
                      {!tableIncluded && (
                        <span className="shrink-0 rounded bg-slate-100 px-1 py-0.5 text-[10px] font-medium text-slate-600">
                          excl
                        </span>
                      )}
                    </div>
                  )}
                  <div
                    role="cell"
                    aria-colindex={columnColIndex}
                    className={`pr-2 min-w-0 flex items-center gap-1.5 ${
                      isPreviewing || isConfiguring
                        ? 'font-semibold text-indigo-900'
                        : isRowPreserved
                          ? 'text-slate-600'
                          : ''
                    }`}
                  >
                    <span className="font-mono truncate" title={name}>
                      {name}
                    </span>
                    {similarity && similarity.similarColumns.length > 0 ? (
                      <SimilarColumnsPopover
                        similarity={similarity}
                        ariaLabelName={ariaLabelName}
                        onFilterSimilarColumns={onFilterSimilarColumns}
                        scrollContainerRef={scrollContainerRef}
                      />
                    ) : null}
                    {drift ? <SchemaDriftInlineBadge change={drift} /> : null}
                  </div>
                  <div role="cell" aria-colindex={classificationColIndex} className="pr-2 min-w-0">
                    {col ? (
                      <Select
                        aria-label={`Classification for ${ariaLabelName}`}
                        disabled={!rowEditable}
                        title={preservedControlTitle}
                        value={col.classification ?? ''}
                        onChange={(e) =>
                          onPatchColumn(tKey, name, { classification: asLabel(e.target.value) })
                        }
                        className="w-full rounded-md px-2 py-1 text-xs"
                      >
                        <option value="">Unclassified</option>
                        {POLICY_CLASSIFICATION_LABELS.map((l) => (
                          <option key={l} value={l}>
                            {formatClassificationLabel(l)}
                          </option>
                        ))}
                      </Select>
                    ) : (
                      <ClassificationBadge label={catalogLabel} />
                    )}
                  </div>
                  <div role="cell" aria-colindex={actionColIndex} className="pr-2 min-w-0">
                    {col ? (
                      <Select
                        aria-label={`Action for ${ariaLabelName}`}
                        disabled={!rowEditable}
                        title={preservedControlTitle}
                        value={col.action}
                        onChange={(e) => {
                          const nextAction = e.target.value as ColumnAction;
                          onPatchColumn(
                            tKey,
                            name,
                            applyRuleActionChange(col, nextAction, {
                              environment,
                              classification: col.classification,
                            }),
                          );
                        }}
                        className="w-full rounded-md px-2 py-1 text-xs"
                      >
                        {POLICY_COLUMN_ACTIONS.map((a) => (
                          <option key={a} value={a}>
                            {a}
                          </option>
                        ))}
                      </Select>
                    ) : (
                      <span className="text-slate-500">
                        {tableIncluded ? 'denied' : 'table excluded'}
                      </span>
                    )}
                  </div>
                  {keyNameColumn && (
                    <div role="cell" aria-colindex={keyNameColIndex} className="pr-2 min-w-0">
                      {col && actionSupportsKeyName(col.action) ? (
                        keyNameColumn.canReadKeys ? (
                          <Select
                            aria-label={`Key name for ${ariaLabelName}`}
                            disabled={!rowEditable}
                            title={preservedControlTitle}
                            value={col.key_name ?? ''}
                            onChange={(e) =>
                              onPatchColumn(tKey, name, {
                                key_name: e.target.value || null,
                              })
                            }
                            className="w-full min-w-[7.5rem] rounded-md px-2 py-1 font-mono text-xs"
                          >
                            <option value="">Select key…</option>
                            {col.key_name &&
                              !keyNameColumn.tokenizationKeys.some(
                                (k) => k.name === col.key_name,
                              ) && (
                                <option value={col.key_name}>{col.key_name} (unregistered)</option>
                              )}
                            {keyNameColumn.tokenizationKeys.map((k) => (
                              <option key={k.id} value={k.name}>
                                {k.name} (v{k.version})
                              </option>
                            ))}
                          </Select>
                        ) : (
                          <TextInput
                            aria-label={`Key name for ${ariaLabelName}`}
                            disabled={!rowEditable}
                            title={preservedControlTitle}
                            value={col.key_name ?? ''}
                            onChange={(e) =>
                              onPatchColumn(tKey, name, {
                                key_name: e.target.value || null,
                              })
                            }
                            placeholder="patient-token-key"
                            className="w-full min-w-[7.5rem] rounded-md px-2 py-1 font-mono text-xs"
                          />
                        )
                      ) : (
                        <span className="text-slate-400" aria-hidden="true">
                          —
                        </span>
                      )}
                    </div>
                  )}
                  <div role="cell" aria-colindex={parametersColIndex} className="pr-2 min-w-0">
                    {col ? (
                      (() => {
                        const paramsSummary = summarizeColumnParams(col, presetsById);
                        return (
                          <button
                            type="button"
                            aria-label={`Configure parameters for ${ariaLabelName}: ${paramsSummary}`}
                            aria-pressed={isConfiguring}
                            disabled={rowParametersDisabled}
                            title={isRowPreserved ? preservedControlTitle : paramsSummary}
                            onClick={(e) => onConfigureColumn?.(tKey, name, e.currentTarget)}
                            className={`inline-flex max-w-full items-center truncate rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                              isConfiguring
                                ? 'border-primary bg-indigo-100 text-indigo-950'
                                : 'border-outline bg-slate-100 text-slate-700 hover:border-primary hover:bg-indigo-50 hover:text-indigo-900'
                            }`}
                          >
                            <span className="truncate">{paramsSummary}</span>
                          </button>
                        );
                      })()
                    ) : (
                      <span className="text-slate-500" aria-hidden="true">
                        —
                      </span>
                    )}
                  </div>
                  {canPreview && (
                    <div
                      role="cell"
                      aria-colindex={previewColIndex}
                      className="flex justify-center"
                    >
                      {col ? (
                        <button
                          type="button"
                          aria-label={`Preview ${ariaLabelName}`}
                          aria-pressed={isPreviewing}
                          title={
                            isPreviewing
                              ? `Previewing ${ariaLabelName}`
                              : `Preview ${ariaLabelName}`
                          }
                          onClick={() => onPreviewColumn?.(tKey, name)}
                          className={`inline-flex items-center justify-center rounded-md p-1.5 transition-colors ${
                            isPreviewing
                              ? 'bg-indigo-100 text-indigo-800 ring-1 ring-indigo-300'
                              : 'text-slate-500 hover:bg-indigo-50 hover:text-indigo-700'
                          }`}
                        >
                          <Search className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      ) : (
                        <span className="text-slate-400" aria-hidden="true">
                          —
                        </span>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </ScrollableRegion>
  );
}
