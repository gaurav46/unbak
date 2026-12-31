import { isValidElement, useId, useRef, type ReactNode } from 'react';
import { CircleExclamationPoint } from 'lucide-react';
import type {
  CategoricalPartitionPreviewSummary,
  ColumnAction,
  TransformParams,
} from '../api/types';
import { useListRemovalFocus } from '../lib/useDismissFocusRestore';
import { DetailPopover } from './DetailPopover';
import { FieldError, Select, TextInput, mergeDescribedBy } from './FormControls';

export const MAX_PARTITIONS_MIN = 1;
export const MAX_PARTITIONS_MAX = 10000;
export const MAX_PARTITIONS_PLACEHOLDER = '1024';
export const PARTITION_NEAR_CAP_RATIO = 0.8;

const MAX_PARTITIONS_ERROR_MESSAGE = `Max partitions must be a whole number between ${MAX_PARTITIONS_MIN} and ${MAX_PARTITIONS_MAX}.`;

export interface PartitionColumnOption {
  name: string;
  dataType?: string;
  action?: ColumnAction;
}

export interface MaxPartitionsValidationResult {
  parsed: number | null;
  error: string | null;
}

export interface PartitionCapMetrics {
  ratio: number;
  percent: number;
  isNearCap: boolean;
}

function parseStrictInteger(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Returns a plain-text block reason when `columnName` is ineligible for default `partition_by`
 * (`categorical` / `continuous`), mirroring `validate_categorical_partition_by` in
 * `crates/unbak-policy/src/compiler.rs`.
 *
 * Returns `null` when the column is eligible (`keep`, `categorical`, or hidden `action === undefined`).
 */
export function getDefaultPartitionColumnBlockReason(options: {
  columnName: string;
  column: PartitionColumnOption | undefined;
  currentColumnName?: string;
}): string | null {
  const { columnName, column, currentColumnName } = options;
  const trimmed = columnName.trim();
  if (!trimmed) {
    return 'Partition column name cannot be empty. Remove this entry before saving.';
  }
  if (currentColumnName && trimmed === currentColumnName) {
    return `Column "${trimmed}" cannot partition itself. Remove it before saving.`;
  }
  if (!column) {
    return `Column "${trimmed}" is unknown or not listed in this table. Remove it before saving.`;
  }
  if (column.action === undefined || column.action === 'keep' || column.action === 'categorical') {
    return null;
  }
  if (column.action === 'drop') {
    return `Column "${trimmed}" is dropped. Change it to keep or categorical, or remove it.`;
  }
  return `Column "${trimmed}" uses ${column.action}; partition_by requires keep, categorical, or a hidden column. Update or remove it.`;
}

/**
 * Returns sibling columns eligible for `partition_by`: excludes the current column and
 * already-selected columns, keeping only `keep`, `categorical`, or hidden (`action === undefined`)
 * columns.
 */
export function filterEligiblePartitionColumns<T extends PartitionColumnOption>(
  tableColumns: readonly T[],
  currentColumnName: string | undefined,
  selectedPartitionBy: readonly string[],
): T[] {
  const selectedSet = new Set(selectedPartitionBy.map((col) => col.trim()));
  return tableColumns.filter(
    (col) =>
      col.name !== currentColumnName &&
      !selectedSet.has(col.name) &&
      (col.action === undefined || col.action === 'keep' || col.action === 'categorical'),
  );
}

/**
 * Validates a raw `max_partitions` draft string against the `[1, 10000]` integer range.
 * Empty/whitespace strings are valid and yield `{ parsed: null, error: null }`.
 */
export function validateMaxPartitionsDraft(raw: string): MaxPartitionsValidationResult {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { parsed: null, error: null };
  }
  const parsed = parseStrictInteger(trimmed);
  if (parsed === null || parsed < MAX_PARTITIONS_MIN || parsed > MAX_PARTITIONS_MAX) {
    return { parsed: null, error: MAX_PARTITIONS_ERROR_MESSAGE };
  }
  return { parsed, error: null };
}

/**
 * Computes partition cap utilization ratio, clamped percentage (0..100), and near-cap warning flag
 * (`ratio >= 0.8`).
 */
export function computePartitionCapMetrics(
  summary: Pick<
    CategoricalPartitionPreviewSummary,
    'observed_partitions' | 'max_partitions'
  > | null,
): PartitionCapMetrics {
  const ratio =
    summary && summary.max_partitions > 0
      ? summary.observed_partitions / summary.max_partitions
      : 0;
  const isNearCap = summary !== null && ratio >= PARTITION_NEAR_CAP_RATIO;
  const percent = Math.min(100, Math.max(0, Math.round(ratio * 100)));
  return { ratio, percent, isNearCap };
}

/**
 * Returns updated `TransformParams` with `columnName` appended to `partition_by`, or `undefined`
 * when `columnName` is blank or already selected.
 */
export function addPartitionColumnParams(
  params: TransformParams | null | undefined,
  selectedPartitionBy: readonly string[],
  columnName: string,
): TransformParams | undefined {
  const trimmed = columnName.trim();
  if (!trimmed || selectedPartitionBy.includes(trimmed)) {
    return undefined;
  }
  return {
    ...params,
    partition_by: [...selectedPartitionBy, trimmed],
  };
}

/**
 * Returns updated `TransformParams` with `columnName` removed from `partition_by`.
 * Deletes `partition_by` when no columns remain and returns `null` if no param keys remain.
 */
export function removePartitionColumnParams(
  params: TransformParams | null | undefined,
  selectedPartitionBy: readonly string[],
  columnName: string,
): TransformParams | null {
  const removeIdx = selectedPartitionBy.indexOf(columnName);
  const remaining =
    removeIdx === -1
      ? [...selectedPartitionBy]
      : [...selectedPartitionBy.slice(0, removeIdx), ...selectedPartitionBy.slice(removeIdx + 1)];
  const next: TransformParams = { ...params };
  if (remaining.length > 0) {
    next.partition_by = remaining;
  } else {
    delete next.partition_by;
  }
  return Object.keys(next).length > 0 ? next : null;
}

/**
 * Returns updated `TransformParams` with `max_partitions` set to `nextMaxPartitions`, or removed
 * when `null` (returning `null` if no param keys remain).
 */
export function updateMaxPartitionsParams(
  params: TransformParams | null | undefined,
  nextMaxPartitions: number | null,
): TransformParams | null {
  if (nextMaxPartitions === null) {
    const next: TransformParams = { ...params };
    delete next.max_partitions;
    return Object.keys(next).length > 0 ? next : null;
  }
  return {
    ...params,
    max_partitions: nextMaxPartitions,
  };
}

export interface PartitionByFieldProps<T extends PartitionColumnOption = PartitionColumnOption> {
  selectedColumns: readonly string[];
  tableColumns: readonly T[];
  currentColumnName?: string;
  editable: boolean;
  selectId?: string;
  labelClassName: string;
  selectClassName: string;
  /** When true, renders the right-aligned "Optional" badge next to the label. */
  showOptionalBadge?: boolean;
  /** Optional helper text rendered below the Select picker. */
  helperText?: ReactNode;
  /** Optional predicate returning a block reason when a column is ineligible for `partition_by`. */
  getColumnBlockReason?: (columnName: string, column: T | undefined) => string | null;
  /** Optional formatter for eligible option labels in the Select menu. */
  formatOptionLabel?: (column: T) => string;
  /** Optional `data-testid` for the inline validation live region. */
  errorTestId?: string;
  /** Optional renderer for excluded-column hint text below the Select picker. */
  renderHint?: (excludedCount: number, hintId: string) => ReactNode;
  onAddColumn: (columnName: string) => void;
  onRemoveColumn: (columnName: string) => void;
}

export function PartitionByField<T extends PartitionColumnOption = PartitionColumnOption>({
  selectedColumns,
  tableColumns,
  currentColumnName,
  editable,
  selectId,
  labelClassName,
  selectClassName,
  showOptionalBadge = false,
  helperText,
  getColumnBlockReason,
  formatOptionLabel,
  errorTestId,
  renderHint,
  onAddColumn,
  onRemoveColumn,
}: PartitionByFieldProps<T>) {
  const generatedSelectId = useId();
  const resolvedSelectId = selectId ?? generatedSelectId;
  const errorContainerId = `${resolvedSelectId}-error`;
  const hintId = `${resolvedSelectId}-hint`;
  const helperId = `${resolvedSelectId}-helper`;
  const partitionAddSelectRef = useRef<HTMLSelectElement | null>(null);
  const { armRemovalFocus, getItemRef } = useListRemovalFocus({
    itemCount: selectedColumns.length,
    fallbackRef: partitionAddSelectRef,
    fallbackToMainContent: false,
  });

  const selectedSet = new Set(selectedColumns.map((col) => col.trim()));
  const tableColumnsByName = new Map(tableColumns.map((col) => [col.name, col]));
  const resolveColumnBlockReason =
    getColumnBlockReason ??
    ((columnName: string, column: T | undefined) =>
      getDefaultPartitionColumnBlockReason({
        columnName,
        column,
        currentColumnName,
      }));

  const eligiblePartitionColumns = getColumnBlockReason
    ? tableColumns.filter(
        (col) => !selectedSet.has(col.name) && getColumnBlockReason(col.name, col) === null,
      )
    : filterEligiblePartitionColumns(tableColumns, currentColumnName, selectedColumns);

  const excludedPartitionColumnCount = tableColumns.filter(
    (col) =>
      col.name !== currentColumnName &&
      !selectedSet.has(col.name) &&
      resolveColumnBlockReason(col.name, col) !== null,
  ).length;

  const seenSelected = new Set<string>();
  const invalidSelectedPartitions: Array<{
    index: number;
    columnName: string;
    reason: string;
  }> = [];
  for (const [index, colName] of selectedColumns.entries()) {
    const trimmed = colName.trim();
    let reason: string | null;
    if (trimmed && seenSelected.has(trimmed)) {
      reason = `Column "${trimmed}" is duplicated in partition_by. Remove the duplicate entry before saving.`;
    } else {
      if (trimmed) {
        seenSelected.add(trimmed);
      }
      reason = resolveColumnBlockReason(colName, tableColumnsByName.get(trimmed));
    }
    if (reason !== null) {
      invalidSelectedPartitions.push({ index, columnName: colName, reason });
    }
  }
  const invalidPartitionReasonByIndex = new Map(
    invalidSelectedPartitions.map((entry) => [entry.index, entry.reason]),
  );

  const hintNode = renderHint ? renderHint(excludedPartitionColumnCount, hintId) : null;
  const hasHint =
    hintNode !== null && hintNode !== undefined && hintNode !== false && hintNode !== '';
  const explicitHintId =
    hasHint && isValidElement<{ id?: string }>(hintNode) && typeof hintNode.props.id === 'string'
      ? hintNode.props.id
      : undefined;
  const resolvedHintId = explicitHintId ?? hintId;
  const hasHelperText =
    helperText !== null && helperText !== undefined && helperText !== false && helperText !== '';
  const selectDescribedBy = mergeDescribedBy(
    invalidSelectedPartitions.length > 0 ? errorContainerId : undefined,
    hasHint ? resolvedHintId : undefined,
    hasHelperText ? helperId : undefined,
  );

  return (
    <div className="space-y-1.5">
      {showOptionalBadge ? (
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={resolvedSelectId} className={labelClassName}>
            Partition by
          </label>
          <span className="text-[10px] font-medium text-slate-500">Optional</span>
        </div>
      ) : (
        <label htmlFor={resolvedSelectId} className={labelClassName}>
          Partition by
        </label>
      )}

      {selectedColumns.length > 0 && (
        <div
          className="flex flex-wrap items-center gap-1.5"
          role="list"
          aria-label="Selected partition columns"
        >
          {selectedColumns.map((colName, index) => {
            const invalidReason = invalidPartitionReasonByIndex.get(index) ?? null;
            return (
              <span
                key={`${colName}-${index}`}
                role="listitem"
                data-invalid={invalidReason ? 'true' : undefined}
                className={
                  invalidReason
                    ? 'inline-flex items-center gap-1 rounded-md border border-rose-300 bg-rose-50 px-2 py-0.5 text-xs font-medium text-rose-800'
                    : 'inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-xs font-medium text-indigo-800'
                }
              >
                {invalidReason ? (
                  <DetailPopover
                    heading="Invalid partition column"
                    content={invalidReason}
                    ariaLabel={`Invalid partition reason for ${colName}`}
                    triggerClassName="inline-flex items-center rounded font-mono text-[11px] text-rose-800 underline decoration-dotted underline-offset-2 cursor-pointer"
                  >
                    {colName}
                  </DetailPopover>
                ) : (
                  <span className="font-mono text-[11px]">{colName}</span>
                )}
                {editable && (
                  <button
                    ref={getItemRef(index)}
                    type="button"
                    onClick={() => {
                      armRemovalFocus(index);
                      onRemoveColumn(colName);
                    }}
                    aria-label={`Remove partition column ${colName}`}
                    className={
                      invalidReason
                        ? 'ml-0.5 inline-flex h-4 w-4 items-center justify-center rounded text-rose-600 hover:bg-rose-100 hover:text-rose-900 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-rose-500'
                        : 'ml-0.5 inline-flex h-4 w-4 items-center justify-center rounded text-indigo-600 hover:bg-indigo-100 hover:text-indigo-900 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-indigo-500'
                    }
                  >
                    ×
                  </button>
                )}
              </span>
            );
          })}
        </div>
      )}

      <div>
        <div
          id={errorContainerId}
          aria-live="polite"
          aria-atomic="true"
          data-testid={errorTestId}
          className={
            invalidSelectedPartitions.length > 0
              ? 'mb-1.5 flex items-start gap-1.5 rounded-md border border-rose-200 bg-rose-50 px-2.5 py-2 text-[11px] font-medium text-rose-800'
              : undefined
          }
        >
          {invalidSelectedPartitions.length > 0 && (
            <>
              <CircleExclamationPoint
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600"
                aria-hidden="true"
              />
              <div className="space-y-1">
                {invalidSelectedPartitions.map((entry) => (
                  <p key={`${entry.columnName}-${entry.index}`}>{entry.reason}</p>
                ))}
              </div>
            </>
          )}
        </div>

        <Select
          ref={partitionAddSelectRef}
          id={resolvedSelectId}
          disabled={!editable || eligiblePartitionColumns.length === 0}
          aria-invalid={invalidSelectedPartitions.length > 0 || undefined}
          aria-describedby={selectDescribedBy}
          value=""
          onChange={(e) => {
            if (e.target.value) {
              onAddColumn(e.target.value);
            }
          }}
          className={selectClassName}
        >
          <option value="">
            {eligiblePartitionColumns.length > 0
              ? '+ Add column…'
              : 'No additional eligible columns'}
          </option>
          {eligiblePartitionColumns.map((col) => (
            <option key={col.name} value={col.name}>
              {formatOptionLabel
                ? formatOptionLabel(col)
                : `${col.name}${col.action === undefined ? ' (hidden)' : ` (${col.action})`}${col.dataType ? ` · ${col.dataType}` : ''}`}
            </option>
          ))}
        </Select>
      </div>
      {hasHint && (explicitHintId ? hintNode : <div id={hintId}>{hintNode}</div>)}
      {hasHelperText && (
        <p id={helperId} className="text-[11px] text-slate-500 leading-snug">
          {helperText}
        </p>
      )}
    </div>
  );
}

export interface MaxPartitionsFieldProps {
  /** Current displayed value (from parent draft state or persisted params). */
  value: string;
  /** Current persisted `max_partitions` value from `params?.max_partitions`. */
  persistedValue: number | null | undefined;
  editable: boolean;
  errorId?: string;
  labelClassName: string;
  inputClassName: string;
  onDraftChange: (rawValue: string) => void;
  onDraftClear: () => void;
  onCommit: (nextMaxPartitions: number | null) => void;
}

export function MaxPartitionsField({
  value,
  persistedValue,
  editable,
  errorId,
  labelClassName,
  inputClassName,
  onDraftChange,
  onDraftClear,
  onCommit,
}: MaxPartitionsFieldProps) {
  const generatedErrorId = useId();
  const resolvedErrorId = errorId ?? generatedErrorId;
  const { error: maxPartitionsError } = validateMaxPartitionsDraft(value);

  return (
    <div>
      <label className={labelClassName}>
        Max partitions
        <TextInput
          disabled={!editable}
          invalid={Boolean(maxPartitionsError)}
          aria-describedby={maxPartitionsError ? resolvedErrorId : undefined}
          type="number"
          min={MAX_PARTITIONS_MIN}
          max={MAX_PARTITIONS_MAX}
          placeholder={MAX_PARTITIONS_PLACEHOLDER}
          value={value}
          onChange={(e) => {
            const raw = e.target.value;
            onDraftChange(raw);
            if (!raw.trim()) {
              onCommit(null);
              return;
            }
            const { parsed, error } = validateMaxPartitionsDraft(raw);
            if (parsed !== null && error === null) {
              onCommit(parsed);
            }
          }}
          onBlur={() => {
            const trimmed = value.trim();
            if (!trimmed) {
              onDraftClear();
              return;
            }
            const { parsed, error } = validateMaxPartitionsDraft(trimmed);
            if (parsed !== null && error === null) {
              onDraftClear();
              if (parsed !== persistedValue) {
                onCommit(parsed);
              }
            }
          }}
          className={inputClassName}
        />
      </label>
      <FieldError
        id={resolvedErrorId}
        error={maxPartitionsError}
        live="polite"
        className="mt-1 text-[11px]"
      />
    </div>
  );
}

export interface PartitionCardinalityPreviewProps {
  summary: CategoricalPartitionPreviewSummary;
  heading?: string;
  localizedCounts?: boolean;
  showGroupSizes?: boolean;
  surface?: 'subtle' | 'white';
}

export function PartitionCardinalityPreview({
  summary,
  heading = 'Partition cardinality preview',
  localizedCounts = false,
  showGroupSizes = true,
  surface = 'subtle',
}: PartitionCardinalityPreviewProps) {
  const { percent, isNearCap } = computePartitionCapMetrics(summary);
  const observedLabel = localizedCounts
    ? summary.observed_partitions.toLocaleString()
    : String(summary.observed_partitions);
  const maxLabel = localizedCounts
    ? summary.max_partitions.toLocaleString()
    : String(summary.max_partitions);

  const containerSurfaceClass = isNearCap
    ? 'border-amber-300 bg-amber-50/80 text-amber-950'
    : surface === 'white'
      ? 'border-slate-200 bg-white text-slate-800'
      : 'border-slate-200 bg-slate-50 text-slate-800';

  const badgeSurfaceClass = isNearCap
    ? 'bg-amber-100 text-amber-900'
    : surface === 'white'
      ? 'bg-slate-100 text-slate-700'
      : 'bg-slate-200/70 text-slate-700';

  return (
    <div
      data-testid="partition-cardinality-preview"
      className={`rounded-md border p-2.5 text-xs ${containerSurfaceClass}`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-[11px] tracking-tight">{heading}</span>
        <span
          className={`rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${badgeSurfaceClass}`}
        >
          {observedLabel} / {maxLabel}
        </span>
      </div>
      <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
        <div
          className={`h-full rounded-full transition-all ${
            isNearCap ? 'bg-amber-500' : 'bg-indigo-500'
          }`}
          style={{ width: `${percent}%` }}
        />
      </div>
      {showGroupSizes && (
        <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
          <div className="flex items-center justify-between gap-1">
            <dt className="text-slate-500">Largest group</dt>
            <dd className="font-mono font-medium tabular-nums">
              {summary.largest_group_size} {summary.largest_group_size === 1 ? 'row' : 'rows'}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-1">
            <dt className="text-slate-500">Smallest group</dt>
            <dd className="font-mono font-medium tabular-nums">
              {summary.smallest_group_size} {summary.smallest_group_size === 1 ? 'row' : 'rows'}
            </dd>
          </div>
        </dl>
      )}
      {isNearCap && (
        <p className="mt-1.5 text-[11px] font-medium text-amber-900">
          Approaching max_partitions cap — consider reducing partition columns or raising the cap.
        </p>
      )}
    </div>
  );
}
