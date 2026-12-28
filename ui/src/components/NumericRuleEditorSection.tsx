import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { ArrowRight, CircleExclamationPoint, Info, ShieldCheck } from 'lucide-react';
import { previewPolicyColumns } from '../api/hooks';
import type {
  AlgebraicNullPolicy,
  CatalogColumn,
  CatalogTable,
  DivisionByZeroBehavior,
  EmptyGroupFallback,
  PolicyColumnRule,
  PolicyEnvironment,
  PolicyPreviewRequest,
  PolicyPreviewResponse,
  PolicyTableRule,
  PolicyVirtualForeignKey,
  PreviewSampleSource,
  TransformParams,
} from '../api/types';
import {
  isNumericColumnType,
  resolveColumnOutputType,
  type AlgebraicValidationResult,
  type CrossTableSumValidationResult,
} from '../lib/algebraicParser';
import { compactRowOverride, formatColumnActionLabel } from '../lib/transformParams';
import { Select, TextArea } from './FormControls';
import type { TableColumnOption } from './LeafTransformParamsEditor';
import { LiveStatusRegion } from './LiveStatusRegion';

export type NumericRuleMode = 'cross_table_sum' | 'algebraic';

export interface DiscoveredJoinOption {
  id: string;
  childTable: string;
  childTableShort: string;
  childKeyColumns: string[];
  parentKeyColumns: string[];
  foreignKeyName: string;
  isVirtual: boolean;
  label: string;
}

export interface ConditionalOverrideNumericPreview {
  /** 0-based index into `tableRule.rows` being edited. */
  rowRuleIndex: number;
  /** Draft `when` predicate expression for the row rule. */
  predicate: string;
}

export interface NumericRuleDraftValues {
  childTable: string;
  childColumn: string;
  childKeyColumns: string[];
  parentKeyColumns: string[];
  foreignKeyName: string;
  onEmptyGroup: EmptyGroupFallback;
  expression: string;
  algebraicOnNull: AlgebraicNullPolicy;
  onDivideByZero: DivisionByZeroBehavior;
  preserveNulls: boolean;
}

export interface ChildNumericColumnOption {
  name: string;
  typeLabel: string;
  ruleLabel: string;
}

interface PreviewState {
  dataKey: string | null;
  rows: PolicyPreviewResponse['rows'] | null;
  sampleSource: PreviewSampleSource | null;
  warnings: string[];
  error: string | null;
  fetching: boolean;
}

const INITIAL_PREVIEW: PreviewState = {
  dataKey: null,
  rows: null,
  sampleSource: null,
  warnings: [],
  error: null,
  fetching: false,
};

const OPERATORS: readonly string[] = ['+', '-', '*', '/', '(', ')'];
const PREVIEW_DEBOUNCE_MS = 280;

function formatSampleSourceLabel(source: PreviewSampleSource): string {
  switch (source) {
    case 'catalog_masked':
      return 'Catalog masked';
    case 'catalog_unmasked':
      return 'Catalog unmasked';
    case 'synthetic':
      return 'Synthetic sample';
    default: {
      const _exhaustive: never = source;
      return _exhaustive;
    }
  }
}

function isCrossTableSumOmittedWarning(warning: string): boolean {
  const lower = warning.toLowerCase();
  return lower.includes('cross_table_sum') && lower.includes('preview output omitted');
}

function formatPreviewHeaderStatus(params: {
  canPreview: boolean;
  isValid: boolean;
  fetching: boolean;
  hasCurrentPreview: boolean;
  error: string | null;
  sampleSource: PreviewSampleSource | null;
  environment?: PolicyEnvironment;
}): string {
  if (!params.canPreview) return 'Preview permission required';
  if (!params.isValid) return 'Waiting for valid rule';
  if (params.fetching || (!params.hasCurrentPreview && params.error === null)) {
    return 'Computing…';
  }
  if (params.error !== null) return 'Preview unavailable';
  if (params.sampleSource !== null) {
    const sourceLabel = formatSampleSourceLabel(params.sampleSource);
    return params.environment ? `${sourceLabel} · ${params.environment}` : sourceLabel;
  }
  return params.environment ?? 'Preview ready';
}

export function formatNumericTableKey(schema: string, table: string): string {
  return `${schema}.${table}`;
}

export function discoverParentJoinOptions(options: {
  parentTableKey: string;
  parentTableName: string;
  allTables?: readonly PolicyTableRule[];
  catalogTables?: ReadonlyMap<string, CatalogTable>;
  virtualForeignKeys?: readonly PolicyVirtualForeignKey[];
}): DiscoveredJoinOption[] {
  const {
    parentTableKey,
    parentTableName,
    allTables,
    catalogTables,
    virtualForeignKeys = [],
  } = options;
  const out: DiscoveredJoinOption[] = [];
  const seen = new Set<string>();
  const policyTableByKey = allTables
    ? new Map(allTables.map((t) => [formatNumericTableKey(t.schema_name, t.table_name), t]))
    : null;
  const isEligibleChild = (childKey: string): boolean => {
    if (childKey === parentTableKey) return false;
    if (!policyTableByKey) return true;
    const childPolicy = policyTableByKey.get(childKey);
    return Boolean(
      childPolicy && childPolicy.mode !== 'truncate' && childPolicy.mode !== 'preserve_destination',
    );
  };

  if (catalogTables) {
    for (const [childKey, catTable] of catalogTables.entries()) {
      if (!isEligibleChild(childKey)) continue;
      for (const fk of catTable.foreign_keys ?? []) {
        const refKey = formatNumericTableKey(fk.referenced_schema, fk.referenced_table);
        if (refKey !== parentTableKey) continue;
        const id = `${childKey}::${fk.constraint_name}`;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({
          id,
          childTable: childKey,
          childTableShort: catTable.table_name,
          childKeyColumns: [...fk.columns],
          parentKeyColumns: [...fk.referenced_columns],
          foreignKeyName: fk.constraint_name,
          isVirtual: false,
          label: `${catTable.table_name}.${fk.columns.join(', ')} → ${parentTableName}.${fk.referenced_columns.join(', ')} (FK)`,
        });
      }
    }
  }

  for (const vfk of virtualForeignKeys) {
    const refKey = formatNumericTableKey(vfk.parent_schema, vfk.parent_table);
    if (refKey !== parentTableKey) continue;
    const childKey = formatNumericTableKey(vfk.child_schema, vfk.child_table);
    if (!isEligibleChild(childKey)) continue;
    const fkLabelName = vfk.name ?? `vfk_${vfk.child_table}_${vfk.parent_table}`;
    const id = `${childKey}::${fkLabelName}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      childTable: childKey,
      childTableShort: vfk.child_table,
      childKeyColumns: [...vfk.child_columns],
      parentKeyColumns: [...vfk.parent_columns],
      foreignKeyName: fkLabelName,
      isVirtual: true,
      label: `${vfk.child_table}.${vfk.child_columns.join(', ')} → ${parentTableName}.${vfk.parent_columns.join(', ')} (Virtual FK)`,
    });
  }

  return out;
}

export function getChildNumericColumns(options: {
  childTable: string;
  childKeyColumns: readonly string[];
  allTables: readonly PolicyTableRule[];
  catalogTables?: ReadonlyMap<string, CatalogTable>;
}): ChildNumericColumnOption[] {
  const { childTable, childKeyColumns, allTables, catalogTables } = options;
  if (!childTable) return [];

  const childPolicy = allTables.find(
    (t) =>
      formatNumericTableKey(t.schema_name, t.table_name) === childTable ||
      t.table_name === childTable,
  );
  if (!childPolicy) return [];
  const childKey = formatNumericTableKey(childPolicy.schema_name, childPolicy.table_name);
  const childCatalog = catalogTables?.get(childKey) ?? catalogTables?.get(childTable);
  const ruleByCol = new Map(childPolicy.columns.map((c) => [c.column, c]));

  if (childCatalog) {
    return childCatalog.columns
      .filter((c) => {
        const rule = ruleByCol.get(c.name);
        if (!rule || rule.action === 'drop') return false;
        if (childKeyColumns.includes(c.name) && c.is_primary_key) return false;
        return isNumericColumnType(resolveColumnOutputType(rule, c));
      })
      .map((c) => {
        const rule = ruleByCol.get(c.name)!;
        const outputType = resolveColumnOutputType(rule, c);
        return {
          name: c.name,
          typeLabel: (outputType || c.native_type || c.logical_type || 'NUMERIC').toUpperCase(),
          ruleLabel: formatColumnActionLabel(rule.action),
        };
      });
  }

  return childPolicy.columns
    .filter((c) => {
      if (c.action === 'drop') return false;
      const outputType = resolveColumnOutputType(c, null);
      if (outputType && !isNumericColumnType(outputType)) return false;
      return true;
    })
    .map((c) => ({
      name: c.column,
      typeLabel: (resolveColumnOutputType(c, null) || 'NUMERIC').toUpperCase(),
      ruleLabel: formatColumnActionLabel(c.action),
    }));
}

export function resolveEffectiveChildColumn(
  childColumn: string,
  childNumericColumns: readonly ChildNumericColumnOption[],
): string {
  if (childColumn) {
    return childColumn;
  }
  return childNumericColumns[0]?.name ?? '';
}

export function buildParentCatalogColumnsMap(options: {
  parentTableKey: string;
  catalogTables?: ReadonlyMap<string, CatalogTable>;
  catalogColumns?: readonly TableColumnOption[];
}): ReadonlyMap<string, CatalogColumn> {
  const { parentTableKey, catalogTables, catalogColumns } = options;
  const cat = catalogTables?.get(parentTableKey);
  if (cat) {
    return new Map(cat.columns.map((c) => [c.name, c]));
  }
  if (!catalogColumns || catalogColumns.length === 0) {
    return new Map();
  }
  const fallback = new Map<string, CatalogColumn>();
  catalogColumns.forEach((col, index) => {
    if (!col.dataType) return;
    fallback.set(col.name, {
      id: `${parentTableKey}:${col.name}`,
      ordinal: index,
      name: col.name,
      logical_type: col.dataType,
      native_type: col.dataType,
      nullable: true,
      is_primary_key: false,
    });
  });
  return fallback;
}

export function buildNumericTransformParams(
  mode: NumericRuleMode,
  values: NumericRuleDraftValues,
  options?: { trimExpression?: boolean },
): TransformParams {
  if (mode === 'cross_table_sum') {
    return {
      child_table: values.childTable,
      child_column: values.childColumn,
      child_key_columns: values.childKeyColumns,
      parent_key_columns: values.parentKeyColumns,
      ...(values.foreignKeyName ? { foreign_key_name: values.foreignKeyName } : {}),
      on_empty_group: values.onEmptyGroup,
      preserve_nulls: values.preserveNulls,
    };
  }
  return {
    expression: options?.trimExpression ? values.expression.trim() : values.expression,
    algebraic_on_null: values.algebraicOnNull,
    on_divide_by_zero: values.onDivideByZero,
    preserve_nulls: values.preserveNulls,
  };
}

function buildNumericPreviewRequest(options: {
  snapshotId: string | null;
  tableRule: PolicyTableRule;
  columnName: string;
  mode: NumericRuleMode;
  values: NumericRuleDraftValues;
  conditionalOverridePreview?: ConditionalOverrideNumericPreview;
}): PolicyPreviewRequest {
  const { snapshotId, tableRule, columnName, mode, values, conditionalOverridePreview } = options;
  const draftParams = buildNumericTransformParams(mode, values);

  if (conditionalOverridePreview && mode === 'algebraic') {
    const { rowRuleIndex, predicate } = conditionalOverridePreview;
    const patchedRows = (tableRule.rows ?? []).map((rr, idx) => {
      if (idx !== rowRuleIndex) return rr;
      return {
        ...rr,
        when: predicate,
        column_overrides: {
          ...(rr.column_overrides ?? {}),
          [columnName]: compactRowOverride({
            action: 'algebraic',
            transform_params: draftParams,
          }),
        },
      };
    });
    return {
      snapshot_id: snapshotId,
      table_rule: {
        ...tableRule,
        rows: patchedRows,
      },
      column: columnName,
      row_rule_index: rowRuleIndex,
      use_unmasked: false,
    };
  }

  const updatedCols = tableRule.columns.map((c) =>
    c.column === columnName ? { ...c, action: mode, transform_params: draftParams } : c,
  );
  return {
    snapshot_id: snapshotId,
    table_rule: {
      ...tableRule,
      columns: updatedCols,
    },
    column: columnName,
    use_unmasked: false,
  };
}

export interface NumericRuleEditorSectionProps {
  policyId: string;
  snapshotId: string | null;
  environment?: PolicyEnvironment;
  tableRule: PolicyTableRule;
  columnRule: PolicyColumnRule;
  mode: NumericRuleMode;
  values: NumericRuleDraftValues;
  joinOptions: readonly DiscoveredJoinOption[];
  childNumericColumns: readonly ChildNumericColumnOption[];
  parentCatalogColumns: ReadonlyMap<string, CatalogColumn>;
  algebraicValidation: AlgebraicValidationResult;
  crossTableValidation: CrossTableSumValidationResult;
  editable: boolean;
  canPreview: boolean;
  /**
   * When false, hides the inline live preview section and skips `previewPolicyColumns` calls
   * (e.g. in docked Table Preview mode where `TablePreviewPanel` already drives live preview).
   */
  showLivePreview?: boolean;
  /** When true, displays a hint pointing to an external Refresh preview button on preview error. */
  showRefreshHint?: boolean;
  /** Optional external nonce to force-refresh the inline live preview. */
  previewRefreshNonce?: number;
  /** Optional callback notifying parent when inline live preview fetching state changes. */
  onPreviewFetchingChange?: (fetching: boolean) => void;
  /**
   * When provided, live preview patches the draft `when` predicate and `algebraic` override into
   * `tableRule.rows[rowRuleIndex]` and sends `row_rule_index` to `previewPolicyColumns`.
   */
  conditionalOverridePreview?: ConditionalOverrideNumericPreview;
  /** Optional external ref to the arithmetic formula textarea. */
  exprInputRef?: RefObject<HTMLTextAreaElement | null>;
  onChangeValues: (patch: Partial<NumericRuleDraftValues>) => void;
  onSelectChildTable: (nextChildTable: string) => void;
  onSelectJoin: (joinId: string) => void;
}

export function NumericRuleEditorSection({
  policyId,
  snapshotId,
  environment,
  tableRule,
  columnRule,
  mode,
  values,
  joinOptions,
  childNumericColumns,
  parentCatalogColumns,
  algebraicValidation,
  crossTableValidation,
  editable,
  canPreview,
  showLivePreview = true,
  showRefreshHint = false,
  previewRefreshNonce = 0,
  onPreviewFetchingChange,
  conditionalOverridePreview,
  exprInputRef,
  onChangeValues,
  onSelectChildTable,
  onSelectJoin,
}: NumericRuleEditorSectionProps) {
  const idPrefix = useId();
  const internalExprInputRef = useRef<HTMLTextAreaElement | null>(null);
  const activeExprInputRef = exprInputRef ?? internalExprInputRef;

  const [previewState, setPreviewState] = useState<PreviewState>(INITIAL_PREVIEW);

  const isValid =
    mode === 'cross_table_sum' ? crossTableValidation.valid : algebraicValidation.valid;
  const activeErrors =
    mode === 'cross_table_sum' ? crossTableValidation.errors : algebraicValidation.errors;
  const activeWarnings =
    mode === 'cross_table_sum' ? crossTableValidation.warnings : algebraicValidation.warnings;

  // Distinct child tables available for Cross-Table Sum dropdown.
  const childTableOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const opt of joinOptions) {
      map.set(opt.childTable, opt.childTableShort);
    }
    if (values.childTable && !map.has(values.childTable)) {
      const short = values.childTable.includes('.')
        ? values.childTable.split('.').slice(1).join('.')
        : values.childTable;
      map.set(values.childTable, short);
    }
    return Array.from(map.entries()).map(([fullKey, shortName]) => ({ fullKey, shortName }));
  }, [joinOptions, values.childTable]);

  // Joins matching the currently selected child table.
  const joinsForSelectedChild = useMemo(
    () => joinOptions.filter((o) => o.childTable === values.childTable),
    [joinOptions, values.childTable],
  );

  // Numeric sibling columns for Algebraic chip insertion.
  const numericSiblingChips = useMemo(() => {
    return tableRule.columns
      .filter((c) => {
        if (c.column === columnRule.column) return false;
        if (c.action === 'drop') return false;
        const meta = parentCatalogColumns.get(c.column);
        if (meta) {
          return isNumericColumnType(meta.logical_type || meta.native_type);
        }
        return true;
      })
      .map((c) => ({
        column: c.column,
        actionLabel: formatColumnActionLabel(c.action),
        typeLabel: parentCatalogColumns.get(c.column)?.native_type?.toUpperCase() ?? null,
      }));
  }, [tableRule.columns, columnRule.column, parentCatalogColumns]);

  const previewDraftKey = useMemo(
    () =>
      JSON.stringify({
        mode,
        childTable: values.childTable,
        childColumn: values.childColumn,
        childKeyColumns: values.childKeyColumns,
        parentKeyColumns: values.parentKeyColumns,
        onEmptyGroup: values.onEmptyGroup,
        expression: values.expression,
        algebraicOnNull: values.algebraicOnNull,
        onDivideByZero: values.onDivideByZero,
        preserveNulls: values.preserveNulls,
        predicate: conditionalOverridePreview?.predicate ?? null,
        rowRuleIndex: conditionalOverridePreview?.rowRuleIndex ?? null,
        previewRefreshNonce,
      }),
    [
      mode,
      values.childTable,
      values.childColumn,
      values.childKeyColumns,
      values.parentKeyColumns,
      values.onEmptyGroup,
      values.expression,
      values.algebraicOnNull,
      values.onDivideByZero,
      values.preserveNulls,
      conditionalOverridePreview?.predicate,
      conditionalOverridePreview?.rowRuleIndex,
      previewRefreshNonce,
    ],
  );

  const previewPayloadRef = useRef({
    tableRule,
    values,
    conditionalOverridePreview,
  });
  useEffect(() => {
    previewPayloadRef.current = {
      tableRule,
      values,
      conditionalOverridePreview,
    };
  }, [tableRule, values, conditionalOverridePreview]);

  useEffect(() => {
    if (!showLivePreview || !canPreview || !isValid) {
      onPreviewFetchingChange?.(false);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void (async () => {
        setPreviewState({
          ...INITIAL_PREVIEW,
          fetching: true,
        });
        onPreviewFetchingChange?.(true);
        try {
          const payload = previewPayloadRef.current;
          const req = buildNumericPreviewRequest({
            snapshotId,
            tableRule: payload.tableRule,
            columnName: columnRule.column,
            mode,
            values: payload.values,
            conditionalOverridePreview: payload.conditionalOverridePreview,
          });
          const resp = await previewPolicyColumns(policyId, req, controller.signal);
          if (!controller.signal.aborted) {
            const targetColResult = (resp.columns ?? []).find(
              (c) => c.column === columnRule.column,
            );
            setPreviewState({
              dataKey: previewDraftKey,
              rows: resp.rows ?? [],
              sampleSource: resp.sample_source ?? null,
              warnings: targetColResult?.warnings ?? [],
              error: null,
              fetching: false,
            });
            onPreviewFetchingChange?.(false);
          }
        } catch (err) {
          if (!controller.signal.aborted) {
            setPreviewState({
              dataKey: previewDraftKey,
              rows: null,
              sampleSource: null,
              warnings: [],
              error: err instanceof Error ? err.message : 'Preview unavailable',
              fetching: false,
            });
            onPreviewFetchingChange?.(false);
          }
        }
      })();
    }, PREVIEW_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
      onPreviewFetchingChange?.(false);
    };
  }, [
    showLivePreview,
    canPreview,
    isValid,
    mode,
    policyId,
    snapshotId,
    columnRule.column,
    previewDraftKey,
    onPreviewFetchingChange,
  ]);

  const insertTokenAtCaret = useCallback(
    (token: string) => {
      const el = activeExprInputRef.current;
      if (!el) {
        onChangeValues({
          expression: values.expression.trim() ? `${values.expression} ${token}` : token,
        });
        return;
      }
      const start = el.selectionStart ?? values.expression.length;
      const end = el.selectionEnd ?? values.expression.length;
      const before = values.expression.slice(0, start);
      const after = values.expression.slice(end);
      const needsLeadingSpace = before.length > 0 && !/[\s(]$/.test(before);
      const needsTrailingSpace = after.length > 0 && !/^[\s)]/.test(after);
      const insertion = `${needsLeadingSpace ? ' ' : ''}${token}${needsTrailingSpace ? ' ' : ''}`;
      const next = before + insertion + after;
      const nextCaret = before.length + insertion.length;
      onChangeValues({ expression: next });
      window.requestAnimationFrame(() => {
        if (el.isConnected) {
          el.focus();
          el.setSelectionRange(nextCaret, nextCaret);
        }
      });
    },
    [activeExprInputRef, onChangeValues, values.expression],
  );

  const parentTableKey = formatNumericTableKey(tableRule.schema_name, tableRule.table_name);
  const childTableDisplay =
    childTableOptions.find((o) => o.fullKey === values.childTable)?.shortName ||
    values.childTable ||
    'child_table';
  const parentKeyDisplay = values.parentKeyColumns[0] ?? 'id';

  const hasSavedInvalidChildColumn =
    Boolean(values.childColumn) &&
    !childNumericColumns.some((col) => col.name === values.childColumn);

  const selectedJoinId =
    joinsForSelectedChild.find((j) => j.foreignKeyName === values.foreignKeyName)?.id ??
    joinsForSelectedChild[0]?.id ??
    '';

  const errorsId = `${idPrefix}-errors`;
  const warningsId = `${idPrefix}-warnings`;
  const exprHintId = `${idPrefix}-expr-hint`;

  const hasAlgebraicErrors = algebraicValidation.errors.length > 0;
  const hasAlgebraicWarnings = algebraicValidation.warnings.length > 0 && !hasAlgebraicErrors;
  const exprDescribedBy = [
    exprHintId,
    hasAlgebraicErrors ? errorsId : null,
    hasAlgebraicWarnings ? warningsId : null,
  ]
    .filter(Boolean)
    .join(' ');

  const hasCrossTableErrors = crossTableValidation.errors.length > 0;
  const hasCrossTableWarnings = crossTableValidation.warnings.length > 0 && !hasCrossTableErrors;
  const childTableInvalid =
    hasCrossTableErrors &&
    (!values.childTable.trim() || values.childTable.trim() === parentTableKey);
  const joinInvalid =
    hasCrossTableErrors &&
    (values.childKeyColumns.length === 0 ||
      values.parentKeyColumns.length === 0 ||
      values.childKeyColumns.length !== values.parentKeyColumns.length);
  const childColInvalid =
    hasCrossTableErrors &&
    (!values.childColumn.trim() ||
      crossTableValidation.errors.some((e) => /child column|column ".*?" does not exist/i.test(e)));

  const childTableDescribedBy =
    [childTableInvalid ? errorsId : null, hasCrossTableWarnings ? warningsId : null]
      .filter(Boolean)
      .join(' ') || undefined;
  const joinDescribedBy =
    [joinInvalid ? errorsId : null, hasCrossTableWarnings ? warningsId : null]
      .filter(Boolean)
      .join(' ') || undefined;
  const childColDescribedBy =
    [childColInvalid ? errorsId : null, hasCrossTableWarnings ? warningsId : null]
      .filter(Boolean)
      .join(' ') || undefined;

  const warningMessage =
    activeWarnings.length > 0 && activeErrors.length === 0 ? activeWarnings.join(' ') : null;

  const hasCurrentPreview = canPreview && isValid && previewState.dataKey === previewDraftKey;
  const activePreviewError = hasCurrentPreview ? previewState.error : null;
  const visiblePreviewRows =
    hasCurrentPreview && activePreviewError === null ? (previewState.rows ?? []) : null;
  const activePreviewWarnings =
    hasCurrentPreview && activePreviewError === null ? previewState.warnings : [];
  const activeSampleSource =
    hasCurrentPreview && activePreviewError === null ? previewState.sampleSource : null;
  const hasCrossTableOmittedWarning =
    mode === 'cross_table_sum' && activePreviewWarnings.some(isCrossTableSumOmittedWarning);
  const hasPrimaryKeyCell =
    visiblePreviewRows !== null &&
    visiblePreviewRows.slice(0, 4).some((row) => {
      const pkCell = row.cells[parentKeyDisplay];
      const pkValue = pkCell?.output ?? pkCell?.input;
      return pkValue !== null && pkValue !== undefined && pkValue !== '';
    });
  const previewHeaderStatus = formatPreviewHeaderStatus({
    canPreview,
    isValid,
    fetching: previewState.fetching,
    hasCurrentPreview,
    error: activePreviewError,
    sampleSource: activeSampleSource,
    environment,
  });

  return (
    <div data-testid="numeric-rule-editor-section" className="space-y-4">
      {mode === 'cross_table_sum' ? (
        <>
          {/* Two-wave execution strip */}
          <div className="rounded-lg border border-outline bg-surface-muted/60 p-3.5">
            <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
              <span className="inline-flex items-center gap-1.5 rounded-md border border-outline bg-white px-2.5 py-1 text-ink">
                <span className="h-1.5 w-1.5 rounded-full bg-brand" />
                Wave 1: {childTableDisplay} (masked)
              </span>
              <ArrowRight className="h-3.5 w-3.5 text-ink-muted" aria-hidden="true" />
              <span className="inline-flex items-center gap-1.5 rounded-md bg-emerald-100 px-2.5 py-1 font-medium text-emerald-950">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-700" />
                Wave 2: {tableRule.table_name} (rollup)
              </span>
            </div>
            <p className="mt-2.5 flex items-center gap-1.5 text-xs text-ink-muted">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-700" aria-hidden="true" />
              Runs before masked data is written to your destination.
            </p>
          </div>

          {/* Child table */}
          <div>
            <label
              htmlFor={`${idPrefix}-child-table`}
              className="mb-1.5 block text-xs font-medium text-ink"
            >
              Child table
            </label>
            <Select
              id={`${idPrefix}-child-table`}
              value={values.childTable}
              disabled={!editable || childTableOptions.length === 0}
              invalid={childTableInvalid}
              aria-describedby={childTableDescribedBy}
              onChange={(e) => onSelectChildTable(e.target.value)}
              className="w-full rounded-md px-3 py-2 font-mono text-xs text-ink"
            >
              {childTableOptions.length === 0 ? (
                <option value="">No child tables with FK to {tableRule.table_name}</option>
              ) : (
                childTableOptions.map((opt) => (
                  <option key={opt.fullKey} value={opt.fullKey}>
                    {opt.shortName}
                  </option>
                ))
              )}
            </Select>
          </div>

          {/* Join relationship */}
          <div>
            <label
              htmlFor={`${idPrefix}-join-fk`}
              className="mb-1.5 block text-xs font-medium text-ink"
            >
              Join relationship
            </label>
            <Select
              id={`${idPrefix}-join-fk`}
              value={selectedJoinId}
              disabled={!editable || joinsForSelectedChild.length === 0}
              invalid={joinInvalid}
              aria-describedby={joinDescribedBy}
              onChange={(e) => onSelectJoin(e.target.value)}
              className="w-full rounded-md px-3 py-2 font-mono text-xs text-ink"
            >
              {joinsForSelectedChild.length === 0 ? (
                <option value="">
                  {values.childKeyColumns.length > 0
                    ? `${childTableDisplay}.${values.childKeyColumns.join(', ')} → ${tableRule.table_name}.${values.parentKeyColumns.join(', ')}`
                    : 'No foreign-key relationship discovered'}
                </option>
              ) : (
                joinsForSelectedChild.map((j) => (
                  <option key={j.id} value={j.id}>
                    {j.label}
                  </option>
                ))
              )}
            </Select>
          </div>

          {/* Child numeric column */}
          <div>
            <label
              htmlFor={`${idPrefix}-child-col`}
              className="mb-1.5 block text-xs font-medium text-ink"
            >
              Child numeric column
            </label>
            <Select
              id={`${idPrefix}-child-col`}
              value={values.childColumn}
              disabled={
                !editable || (childNumericColumns.length === 0 && !hasSavedInvalidChildColumn)
              }
              invalid={childColInvalid}
              aria-describedby={childColDescribedBy}
              onChange={(e) => onChangeValues({ childColumn: e.target.value })}
              className="w-full rounded-md px-3 py-2 font-mono text-xs text-ink"
            >
              {hasSavedInvalidChildColumn && (
                <option value={values.childColumn}>{values.childColumn} · unavailable</option>
              )}
              {childNumericColumns.length === 0 && !hasSavedInvalidChildColumn ? (
                <option value="">No numeric columns available</option>
              ) : (
                childNumericColumns.map((col) => (
                  <option key={col.name} value={col.name}>
                    {col.name} · {col.typeLabel} · {col.ruleLabel}
                  </option>
                ))
              )}
            </Select>
          </div>

          {/* Empty group fallback */}
          <fieldset>
            <legend className="mb-2 text-xs font-medium text-ink">Empty group fallback</legend>
            <div className="flex items-center gap-6">
              <label className="inline-flex cursor-pointer items-center gap-2 font-mono text-xs text-ink">
                <input
                  type="radio"
                  name={`${idPrefix}-empty-group`}
                  value="zero"
                  checked={values.onEmptyGroup === 'zero'}
                  disabled={!editable}
                  onChange={() => onChangeValues({ onEmptyGroup: 'zero' })}
                  className="h-4 w-4 accent-emerald-800"
                />
                0.00
              </label>
              <label className="inline-flex cursor-pointer items-center gap-2 font-mono text-xs text-ink">
                <input
                  type="radio"
                  name={`${idPrefix}-empty-group`}
                  value="null"
                  checked={values.onEmptyGroup === 'null'}
                  disabled={!editable}
                  onChange={() => onChangeValues({ onEmptyGroup: 'null' })}
                  className="h-4 w-4 accent-emerald-800"
                />
                NULL
              </label>
            </div>
          </fieldset>
        </>
      ) : (
        <>
          {/* Algebraic expression input */}
          <div>
            <label
              htmlFor={`${idPrefix}-expr`}
              className="mb-1.5 block text-xs font-medium text-ink"
            >
              Arithmetic formula
            </label>
            <TextArea
              ref={activeExprInputRef}
              id={`${idPrefix}-expr`}
              rows={3}
              value={values.expression}
              disabled={!editable}
              invalid={hasAlgebraicErrors}
              aria-describedby={exprDescribedBy}
              onChange={(e) => onChangeValues({ expression: e.target.value })}
              placeholder="e.g. subtotal + tax"
              spellCheck={false}
              className="w-full rounded-md px-3 py-2 font-mono text-xs text-ink"
            />
            <p id={exprHintId} className="mt-1 text-[11px] text-ink-muted">
              Computes exact values from masked numeric columns in this table.
            </p>
          </div>

          {/* Quick operators + numeric sibling chips */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 text-[11px] font-medium text-ink-muted">Operators:</span>
              {OPERATORS.map((op) => (
                <button
                  key={op}
                  type="button"
                  disabled={!editable}
                  onClick={() => insertTokenAtCaret(op)}
                  className="rounded border border-outline bg-surface-muted px-2 py-0.5 font-mono text-xs font-medium text-ink transition-colors hover:border-brand hover:bg-white disabled:opacity-50"
                >
                  {op}
                </button>
              ))}
            </div>
            {numericSiblingChips.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-[11px] font-medium text-ink-muted">
                  Numeric siblings:
                </span>
                {numericSiblingChips.map((chip) => (
                  <button
                    key={chip.column}
                    type="button"
                    disabled={!editable}
                    onClick={() => insertTokenAtCaret(chip.column)}
                    className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50/70 px-2.5 py-0.5 font-mono text-[11px] text-emerald-950 transition-colors hover:border-emerald-400 hover:bg-emerald-100 disabled:opacity-50"
                  >
                    <span>{chip.column}</span>
                    <span className="text-emerald-700/80">· {chip.actionLabel}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Null & divide-by-zero behavior */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label
                htmlFor={`${idPrefix}-alg-null`}
                className="mb-1.5 block text-xs font-medium text-ink"
              >
                On NULL sibling
              </label>
              <Select
                id={`${idPrefix}-alg-null`}
                value={values.algebraicOnNull}
                disabled={!editable}
                onChange={(e) =>
                  onChangeValues({ algebraicOnNull: e.target.value as AlgebraicNullPolicy })
                }
                className="w-full rounded-md px-2.5 py-2 text-xs text-ink"
              >
                <option value="propagate_null">Propagate NULL</option>
                <option value="zero">Treat NULL as 0</option>
              </Select>
            </div>
            <div>
              <label
                htmlFor={`${idPrefix}-div-zero`}
                className="mb-1.5 block text-xs font-medium text-ink"
              >
                On divide by zero
              </label>
              <Select
                id={`${idPrefix}-div-zero`}
                value={values.onDivideByZero}
                disabled={!editable}
                onChange={(e) =>
                  onChangeValues({ onDivideByZero: e.target.value as DivisionByZeroBehavior })
                }
                className="w-full rounded-md px-2.5 py-2 text-xs text-ink"
              >
                <option value="null">Return NULL</option>
                <option value="error">Fail run</option>
              </Select>
            </div>
          </div>
        </>
      )}

      {/* Preserve source NULLs */}
      <label className="flex cursor-pointer items-center gap-2 text-xs text-ink">
        <input
          type="checkbox"
          checked={values.preserveNulls}
          disabled={!editable}
          onChange={(e) => onChangeValues({ preserveNulls: e.target.checked })}
          className="h-3.5 w-3.5 rounded accent-emerald-800"
        />
        Preserve NULLs when source target value is NULL
      </label>

      {/* Validation errors / warnings */}
      {activeErrors.length > 0 && (
        <div
          id={errorsId}
          role="alert"
          className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-900"
        >
          <div className="flex items-start gap-2">
            <CircleExclamationPoint
              className="mt-0.5 h-4 w-4 shrink-0 text-rose-600"
              aria-hidden="true"
            />
            <ul className="space-y-1">
              {activeErrors.map((err) => (
                <li key={err}>{err}</li>
              ))}
            </ul>
          </div>
        </div>
      )}
      <LiveStatusRegion
        id={warningsId}
        tone="warning"
        variant="compact"
        message={warningMessage}
        className="w-full"
      />

      {/* Live preview table */}
      {showLivePreview && (
        <div data-testid="numeric-rule-live-preview">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-ink">Live preview</span>
            <LiveStatusRegion
              variant="inline"
              tone="info"
              message={previewHeaderStatus}
              className="text-[11px] text-ink-muted"
            />
          </div>

          {!canPreview ? (
            <p className="rounded-lg border border-outline bg-surface-subtle/40 px-3 py-2.5 text-xs text-ink-muted">
              Preview permission is required to inspect row-aligned sample outputs.
            </p>
          ) : !isValid ? (
            <p className="rounded-lg border border-outline bg-surface-subtle/40 px-3 py-2.5 text-xs text-ink-muted">
              {mode === 'cross_table_sum'
                ? activeErrors.length > 0
                  ? 'Fix validation errors above to preview cross-table sum sample rows.'
                  : 'Configure join and child column to preview cross-table sum sample rows.'
                : activeErrors.length > 0
                  ? 'Fix formula validation errors above to preview computed values.'
                  : 'Enter a valid formula to preview computed values.'}
            </p>
          ) : activePreviewError !== null ? (
            <div
              role="alert"
              className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-700"
            >
              <p>Preview unavailable: {activePreviewError}</p>
              {showRefreshHint && (
                <p className="mt-1 text-rose-700/80">Use Refresh preview below to try again.</p>
              )}
            </div>
          ) : (
            <>
              {activePreviewWarnings.length > 0 && (
                <div
                  role="status"
                  className="mb-2 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
                >
                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" aria-hidden="true" />
                  <div className="space-y-1">
                    {activePreviewWarnings.map((warning) => (
                      <p key={warning}>
                        {isCrossTableSumOmittedWarning(warning)
                          ? 'Cross-table sum aggregates child rows during pipeline execution. Live preview shows source rows without rollup totals.'
                          : warning}
                      </p>
                    ))}
                  </div>
                </div>
              )}

              <div className="overflow-hidden rounded-lg border border-outline bg-white">
                {mode === 'cross_table_sum' ? (
                  <table className="w-full border-collapse text-left font-mono text-xs">
                    <caption className="sr-only">
                      {`Cross-table sum live preview for ${tableRule.table_name}.${columnRule.column}`}
                    </caption>
                    <thead>
                      <tr className="border-b border-outline bg-surface-muted/70 text-[10px] font-semibold uppercase tracking-wider text-ink-muted">
                        <th scope="col" className="px-3 py-2">
                          {hasPrimaryKeyCell ? parentKeyDisplay.toUpperCase() : 'ROW'}
                        </th>
                        <th scope="col" className="px-3 py-2">
                          SOURCE {columnRule.column.toUpperCase()}
                        </th>
                        <th scope="col" className="px-3 py-2 text-right">
                          RECOMPUTED {columnRule.column.toUpperCase()}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-outline/60 tabular-nums">
                      {visiblePreviewRows === null ? (
                        <tr>
                          <td
                            colSpan={3}
                            className="px-3 py-4 text-center font-sans text-xs text-ink-muted"
                          >
                            Computing preview…
                          </td>
                        </tr>
                      ) : visiblePreviewRows.length === 0 ? (
                        <tr>
                          <td
                            colSpan={3}
                            className="px-3 py-4 text-center font-sans text-xs text-ink-muted"
                          >
                            No sample rows returned.
                          </td>
                        </tr>
                      ) : (
                        visiblePreviewRows.slice(0, 4).map((row, idx) => {
                          const pkCell = row.cells[parentKeyDisplay];
                          const pkValue = pkCell?.output ?? pkCell?.input;
                          const rowLabel =
                            pkValue !== null && pkValue !== undefined && pkValue !== ''
                              ? pkValue
                              : `#${(row.row_index ?? idx) + 1}`;
                          const targetCell = row.cells[columnRule.column];
                          const hasOutput =
                            targetCell?.output !== null && targetCell?.output !== undefined;
                          return (
                            <tr key={row.row_index ?? idx}>
                              <td className="px-3 py-2 text-ink">{rowLabel}</td>
                              <td className="px-3 py-2 text-ink-muted">
                                {targetCell?.input ?? 'NULL'}
                              </td>
                              <td className="px-3 py-2 text-right font-medium text-ink">
                                {hasOutput ? (
                                  targetCell.output
                                ) : hasCrossTableOmittedWarning ? (
                                  <span className="font-normal text-ink-muted">
                                    Run-time rollup
                                  </span>
                                ) : (
                                  <span className="font-normal text-ink-muted">NULL</span>
                                )}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                ) : (
                  <table className="w-full border-collapse text-left font-mono text-xs">
                    <caption className="sr-only">
                      {`Algebraic formula live preview for ${tableRule.table_name}.${columnRule.column}`}
                    </caption>
                    <thead>
                      <tr className="border-b border-outline bg-surface-muted/70 text-[10px] font-semibold uppercase tracking-wider text-ink-muted">
                        <th scope="col" className="px-3 py-2">
                          ROW
                        </th>
                        <th scope="col" className="px-3 py-2">
                          SOURCE {columnRule.column.toUpperCase()}
                        </th>
                        <th scope="col" className="px-3 py-2 text-right">
                          COMPUTED {columnRule.column.toUpperCase()}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-outline/60 tabular-nums">
                      {visiblePreviewRows === null ? (
                        <tr>
                          <td
                            colSpan={3}
                            className="px-3 py-4 text-center font-sans text-xs text-ink-muted"
                          >
                            Computing preview…
                          </td>
                        </tr>
                      ) : visiblePreviewRows.length === 0 ? (
                        <tr>
                          <td
                            colSpan={3}
                            className="px-3 py-4 text-center font-sans text-xs text-ink-muted"
                          >
                            No sample rows returned.
                          </td>
                        </tr>
                      ) : (
                        visiblePreviewRows.slice(0, 4).map((row, idx) => {
                          const targetCell = row.cells[columnRule.column];
                          return (
                            <tr key={row.row_index ?? idx}>
                              <td className="px-3 py-2 text-ink-muted">
                                #{(row.row_index ?? idx) + 1}
                              </td>
                              <td className="px-3 py-2 text-ink-muted">
                                {targetCell?.input ?? 'NULL'}
                              </td>
                              <td className="px-3 py-2 text-right font-medium text-ink">
                                {targetCell?.output ?? 'NULL'}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
