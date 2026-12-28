import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Calculator,
  CircleExclamationPoint,
  Info,
  RefreshCw,
  ShieldCheck,
  Sigma,
  X,
} from 'lucide-react';
import { previewPolicyColumns } from '../api/hooks';
import type {
  AlgebraicNullPolicy,
  CatalogColumn,
  CatalogTable,
  ClassificationLabel,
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
  validateAlgebraicExpression,
  validateCrossTableSumConfig,
} from '../lib/algebraicParser';
import { formatColumnActionLabel } from '../lib/transformParams';
import { ActionButton, OutlinedButton, Select, SoftDisabledButton, TextArea } from './FormControls';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ScrollableRegion } from './ScrollableRegion';
import { SlideOverDrawer } from './SlideOverDrawer';
import { Tabs, type TabItem } from './Tabs';
import { UnsavedChangesDialog } from './UnsavedChangesDialog';

export interface NumericRuleDrawerProps {
  policyId: string;
  snapshotId: string | null;
  environment: PolicyEnvironment;
  tableRule: PolicyTableRule;
  columnRule: PolicyColumnRule;
  allTables: readonly PolicyTableRule[];
  catalogTables?: ReadonlyMap<string, CatalogTable>;
  virtualForeignKeys?: readonly PolicyVirtualForeignKey[];
  catalogClassifications?: ReadonlyMap<string, ClassificationLabel>;
  editable: boolean;
  canPreview: boolean;
  onApply: (patch: Partial<PolicyColumnRule>) => void;
  onClose: () => void;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}

type NumericRuleMode = 'cross_table_sum' | 'algebraic';

interface DiscoveredJoinOption {
  id: string;
  childTable: string;
  childTableShort: string;
  childKeyColumns: string[];
  parentKeyColumns: string[];
  foreignKeyName: string;
  isVirtual: boolean;
  label: string;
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
const EMPTY_STRING_LIST: string[] = [];

interface ChildNumericColumnOption {
  name: string;
  typeLabel: string;
  ruleLabel: string;
}

function formatTableKey(schema: string, table: string): string {
  return `${schema}.${table}`;
}

function getChildNumericColumns(
  targetChildTable: string,
  targetChildKeyColumns: readonly string[],
  allTables: readonly PolicyTableRule[],
  catalogTables?: ReadonlyMap<string, CatalogTable>,
): ChildNumericColumnOption[] {
  if (!targetChildTable) return [];
  const childPolicy = allTables.find(
    (t) =>
      formatTableKey(t.schema_name, t.table_name) === targetChildTable ||
      t.table_name === targetChildTable,
  );
  if (!childPolicy) return [];
  const childKey = formatTableKey(childPolicy.schema_name, childPolicy.table_name);
  const childCatalog = catalogTables?.get(childKey) ?? catalogTables?.get(targetChildTable);
  const ruleByCol = new Map(childPolicy.columns.map((c) => [c.column, c]));

  if (childCatalog) {
    return childCatalog.columns
      .filter((c) => {
        const rule = ruleByCol.get(c.name);
        if (!rule || rule.action === 'drop') return false;
        if (targetChildKeyColumns.includes(c.name) && c.is_primary_key) return false;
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
  environment: PolicyEnvironment;
}): string {
  if (!params.canPreview) return 'Preview permission required';
  if (!params.isValid) return 'Waiting for valid rule';
  if (params.fetching || (!params.hasCurrentPreview && params.error === null)) {
    return 'Computing…';
  }
  if (params.error !== null) return 'Preview unavailable';
  if (params.sampleSource !== null) {
    return `${formatSampleSourceLabel(params.sampleSource)} · ${params.environment}`;
  }
  return params.environment;
}

export function NumericRuleDrawer({
  policyId,
  snapshotId,
  environment,
  tableRule,
  columnRule,
  allTables,
  catalogTables,
  virtualForeignKeys = [],
  catalogClassifications,
  editable,
  canPreview,
  onApply,
  onClose,
  returnFocusRef,
}: NumericRuleDrawerProps) {
  const titleId = useId();
  const exprInputRef = useRef<HTMLTextAreaElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  const initialMode: NumericRuleMode =
    columnRule.action === 'cross_table_sum' ? 'cross_table_sum' : 'algebraic';
  const parentTableKey = formatTableKey(tableRule.schema_name, tableRule.table_name);

  const policyTableByKey = useMemo(
    () => new Map(allTables.map((t) => [formatTableKey(t.schema_name, t.table_name), t])),
    [allTables],
  );

  // Discover all eligible FK relationships (catalog + virtual) pointing to this parent table
  // from allow-listed child tables whose mode emits rows.
  const joinOptions = useMemo<DiscoveredJoinOption[]>(() => {
    const out: DiscoveredJoinOption[] = [];
    const seen = new Set<string>();
    const isEligibleChild = (childKey: string): boolean => {
      if (childKey === parentTableKey) return false;
      const childPolicy = policyTableByKey.get(childKey);
      return Boolean(
        childPolicy &&
        childPolicy.mode !== 'truncate' &&
        childPolicy.mode !== 'preserve_destination',
      );
    };

    if (catalogTables) {
      for (const [childKey, catTable] of catalogTables.entries()) {
        if (!isEligibleChild(childKey)) continue;
        for (const fk of catTable.foreign_keys ?? []) {
          const refKey = formatTableKey(fk.referenced_schema, fk.referenced_table);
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
            label: `${catTable.table_name}.${fk.columns.join(', ')} → ${tableRule.table_name}.${fk.referenced_columns.join(', ')} (FK)`,
          });
        }
      }
    }

    for (const vfk of virtualForeignKeys) {
      const refKey = formatTableKey(vfk.parent_schema, vfk.parent_table);
      if (refKey !== parentTableKey) continue;
      const childKey = formatTableKey(vfk.child_schema, vfk.child_table);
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
        label: `${vfk.child_table}.${vfk.child_columns.join(', ')} → ${tableRule.table_name}.${vfk.parent_columns.join(', ')} (Virtual FK)`,
      });
    }

    return out;
  }, [catalogTables, virtualForeignKeys, parentTableKey, tableRule.table_name, policyTableByKey]);

  // Initial state for Cross-Table Sum
  const defaultJoin = joinOptions[0] ?? null;
  const initChildTable = columnRule.transform_params?.child_table ?? defaultJoin?.childTable ?? '';
  const initChildKeyCols =
    columnRule.transform_params?.child_key_columns ??
    defaultJoin?.childKeyColumns ??
    EMPTY_STRING_LIST;
  const initParentKeyCols =
    columnRule.transform_params?.parent_key_columns ??
    defaultJoin?.parentKeyColumns ??
    EMPTY_STRING_LIST;
  const initFkName =
    columnRule.transform_params?.foreign_key_name ?? defaultJoin?.foreignKeyName ?? '';
  const savedChildColumn = columnRule.transform_params?.child_column ?? '';
  const initialChildNumericColumns = useMemo(
    () => getChildNumericColumns(initChildTable, initChildKeyCols, allTables, catalogTables),
    [initChildTable, initChildKeyCols, allTables, catalogTables],
  );
  const initChildColumn = savedChildColumn || (initialChildNumericColumns[0]?.name ?? '');
  const initEmptyGroup: EmptyGroupFallback = columnRule.transform_params?.on_empty_group ?? 'zero';

  // Initial state for Algebraic
  const initExpression = columnRule.transform_params?.expression ?? '';
  const initAlgOnNull: AlgebraicNullPolicy =
    columnRule.transform_params?.algebraic_on_null ?? 'propagate_null';
  const initDivZero: DivisionByZeroBehavior =
    columnRule.transform_params?.on_divide_by_zero ?? 'null';
  const initPreserveNulls = columnRule.transform_params?.preserve_nulls ?? false;

  const [mode, setMode] = useState<NumericRuleMode>(initialMode);
  const [childTable, setChildTable] = useState(initChildTable);
  const [childColumn, setChildColumn] = useState(initChildColumn);
  const [childKeyColumns, setChildKeyColumns] = useState<string[]>(initChildKeyCols);
  const [parentKeyColumns, setParentKeyColumns] = useState<string[]>(initParentKeyCols);
  const [foreignKeyName, setForeignKeyName] = useState(initFkName);
  const [onEmptyGroup, setOnEmptyGroup] = useState<EmptyGroupFallback>(initEmptyGroup);

  const [expression, setExpression] = useState(initExpression);
  const [algebraicOnNull, setAlgebraicOnNull] = useState<AlgebraicNullPolicy>(initAlgOnNull);
  const [onDivideByZero, setOnDivideByZero] = useState<DivisionByZeroBehavior>(initDivZero);
  const [preserveNulls, setPreserveNulls] = useState<boolean>(initPreserveNulls);

  const [unsavedOpen, setUnsavedOpen] = useState(false);
  const [previewRefreshNonce, setPreviewRefreshNonce] = useState(0);
  const [previewState, setPreviewState] = useState<PreviewState>(INITIAL_PREVIEW);

  // Distinct child tables available for Cross-Table Sum dropdown.
  const childTableOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const opt of joinOptions) {
      map.set(opt.childTable, opt.childTableShort);
    }
    if (childTable && !map.has(childTable)) {
      const short = childTable.includes('.')
        ? childTable.split('.').slice(1).join('.')
        : childTable;
      map.set(childTable, short);
    }
    return Array.from(map.entries()).map(([fullKey, shortName]) => ({ fullKey, shortName }));
  }, [joinOptions, childTable]);

  // Joins matching the currently selected child table.
  const joinsForSelectedChild = useMemo(
    () => joinOptions.filter((o) => o.childTable === childTable),
    [joinOptions, childTable],
  );

  // Numeric columns on the selected child table that are allow-listed in childPolicy.columns,
  // not dropped, and produce a numeric output type after any `cast` rule.
  const childNumericColumns = useMemo(
    () => getChildNumericColumns(childTable, childKeyColumns, allTables, catalogTables),
    [childTable, allTables, catalogTables, childKeyColumns],
  );
  // Auto-select first numeric column only when childColumn is empty (new rule or child table change),
  // preserving any already-saved invalid childColumn so existing broken rules stay inspectable.
  const effectiveChildColumn = useMemo(() => {
    if (childColumn) {
      return childColumn;
    }
    return childNumericColumns[0]?.name ?? '';
  }, [childColumn, childNumericColumns]);

  const hasSavedInvalidChildColumn =
    Boolean(effectiveChildColumn) &&
    !childNumericColumns.some((col) => col.name === effectiveChildColumn);

  // Catalog columns map for the current parent table (used in Algebraic mode).
  const parentCatalogColumns = useMemo<ReadonlyMap<string, CatalogColumn>>(() => {
    const cat = catalogTables?.get(parentTableKey);
    if (!cat) return new Map();
    return new Map(cat.columns.map((c) => [c.name, c]));
  }, [catalogTables, parentTableKey]);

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

  // Validation
  const algebraicValidation = useMemo(
    () =>
      validateAlgebraicExpression(expression, {
        targetColumn: columnRule.column,
        tableColumns: tableRule.columns,
        catalogColumns: parentCatalogColumns,
        environment,
        catalogClassifications,
      }),
    [
      expression,
      columnRule.column,
      tableRule.columns,
      parentCatalogColumns,
      environment,
      catalogClassifications,
    ],
  );

  const crossTableValidation = useMemo(
    () =>
      validateCrossTableSumConfig(
        {
          child_table: childTable,
          child_column: effectiveChildColumn,
          child_key_columns: childKeyColumns,
          parent_key_columns: parentKeyColumns,
          foreign_key_name: foreignKeyName || null,
        },
        {
          parentTable: tableRule,
          targetColumn: columnRule.column,
          allTables,
          catalogTables,
          virtualForeignKeys,
          environment,
        },
      ),
    [
      childTable,
      effectiveChildColumn,
      childKeyColumns,
      parentKeyColumns,
      foreignKeyName,
      tableRule,
      columnRule.column,
      allTables,
      catalogTables,
      virtualForeignKeys,
      environment,
    ],
  );

  const isValid =
    mode === 'cross_table_sum' ? crossTableValidation.valid : algebraicValidation.valid;
  const activeErrors =
    mode === 'cross_table_sum' ? crossTableValidation.errors : algebraicValidation.errors;
  const activeWarnings =
    mode === 'cross_table_sum' ? crossTableValidation.warnings : algebraicValidation.warnings;

  const isDirty =
    mode !== initialMode ||
    preserveNulls !== initPreserveNulls ||
    (mode === 'cross_table_sum'
      ? childTable !== initChildTable ||
        effectiveChildColumn !== initChildColumn ||
        onEmptyGroup !== initEmptyGroup ||
        foreignKeyName !== initFkName
      : expression !== initExpression ||
        algebraicOnNull !== initAlgOnNull ||
        onDivideByZero !== initDivZero);

  // Build preview payload
  const previewDraftKey = useMemo(
    () =>
      JSON.stringify({
        mode,
        childTable,
        effectiveChildColumn,
        childKeyColumns,
        parentKeyColumns,
        onEmptyGroup,
        expression,
        algebraicOnNull,
        onDivideByZero,
        preserveNulls,
        previewRefreshNonce,
      }),
    [
      mode,
      childTable,
      effectiveChildColumn,
      childKeyColumns,
      parentKeyColumns,
      onEmptyGroup,
      expression,
      algebraicOnNull,
      onDivideByZero,
      preserveNulls,
      previewRefreshNonce,
    ],
  );

  useEffect(() => {
    if (!canPreview || !isValid) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void (async () => {
        setPreviewState({
          ...INITIAL_PREVIEW,
          fetching: true,
        });
        try {
          const draftParams: TransformParams =
            mode === 'cross_table_sum'
              ? {
                  child_table: childTable,
                  child_column: effectiveChildColumn,
                  child_key_columns: childKeyColumns,
                  parent_key_columns: parentKeyColumns,
                  ...(foreignKeyName ? { foreign_key_name: foreignKeyName } : {}),
                  on_empty_group: onEmptyGroup,
                  preserve_nulls: preserveNulls,
                }
              : {
                  expression,
                  algebraic_on_null: algebraicOnNull,
                  on_divide_by_zero: onDivideByZero,
                  preserve_nulls: preserveNulls,
                };

          const updatedCols = tableRule.columns.map((c) =>
            c.column === columnRule.column
              ? { ...c, action: mode, transform_params: draftParams }
              : c,
          );
          const req: PolicyPreviewRequest = {
            snapshot_id: snapshotId,
            table_rule: {
              ...tableRule,
              columns: updatedCols,
            },
            column: columnRule.column,
            use_unmasked: false,
          };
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
          }
        }
      })();
    }, PREVIEW_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
      setPreviewState(INITIAL_PREVIEW);
    };
  }, [
    canPreview,
    isValid,
    mode,
    childTable,
    effectiveChildColumn,
    childKeyColumns,
    parentKeyColumns,
    foreignKeyName,
    onEmptyGroup,
    expression,
    algebraicOnNull,
    onDivideByZero,
    preserveNulls,
    policyId,
    snapshotId,
    tableRule,
    columnRule.column,
    previewDraftKey,
  ]);

  const handleModeChange = (nextMode: NumericRuleMode) => {
    if (!editable || nextMode === mode) return;
    setMode(nextMode);
    setPreviewState(INITIAL_PREVIEW);
  };

  const handleChildTableChange = (nextChildTable: string) => {
    setChildTable(nextChildTable);
    const matchingJoin = joinOptions.find((o) => o.childTable === nextChildTable);
    if (matchingJoin) {
      setChildKeyColumns(matchingJoin.childKeyColumns);
      setParentKeyColumns(matchingJoin.parentKeyColumns);
      setForeignKeyName(matchingJoin.foreignKeyName);
    }
    setChildColumn('');
  };

  const handleJoinChange = (joinId: string) => {
    const selected = joinOptions.find((o) => o.id === joinId);
    if (!selected) return;
    setChildTable(selected.childTable);
    setChildKeyColumns(selected.childKeyColumns);
    setParentKeyColumns(selected.parentKeyColumns);
    setForeignKeyName(selected.foreignKeyName);
  };

  const insertTokenAtCaret = useCallback(
    (token: string) => {
      const el = exprInputRef.current;
      if (!el) {
        setExpression((prev) => (prev.trim() ? `${prev} ${token}` : token));
        return;
      }
      const start = el.selectionStart ?? expression.length;
      const end = el.selectionEnd ?? expression.length;
      const before = expression.slice(0, start);
      const after = expression.slice(end);
      const needsLeadingSpace = before.length > 0 && !/\s|\($/.test(before);
      const needsTrailingSpace = after.length > 0 && !/^\s|\)/.test(after);
      const insertion = `${needsLeadingSpace ? ' ' : ''}${token}${needsTrailingSpace ? ' ' : ''}`;
      const next = before + insertion + after;
      const nextCaret = before.length + insertion.length;
      setExpression(next);
      window.requestAnimationFrame(() => {
        if (el.isConnected) {
          el.focus();
          el.setSelectionRange(nextCaret, nextCaret);
        }
      });
    },
    [expression],
  );

  const handleApply = () => {
    if (!editable || !isValid) return;
    setUnsavedOpen(false);
    if (mode === 'cross_table_sum') {
      const nextParams: TransformParams = {
        child_table: childTable,
        child_column: effectiveChildColumn,
        child_key_columns: childKeyColumns,
        parent_key_columns: parentKeyColumns,
        ...(foreignKeyName ? { foreign_key_name: foreignKeyName } : {}),
        on_empty_group: onEmptyGroup,
        preserve_nulls: preserveNulls,
      };
      onApply({
        action: 'cross_table_sum',
        key_name: null,
        preset_id: null,
        transform_params: nextParams,
      });
    } else {
      const nextParams: TransformParams = {
        expression: expression.trim(),
        algebraic_on_null: algebraicOnNull,
        on_divide_by_zero: onDivideByZero,
        preserve_nulls: preserveNulls,
      };
      onApply({
        action: 'algebraic',
        key_name: null,
        preset_id: null,
        transform_params: nextParams,
      });
    }
    onClose();
  };

  const handleRequestClose = () => {
    if (editable && isDirty) {
      setUnsavedOpen(true);
      return;
    }
    onClose();
  };

  const childTableDisplay =
    childTableOptions.find((o) => o.fullKey === childTable)?.shortName ||
    childTable ||
    'child_table';
  const parentKeyDisplay = parentKeyColumns[0] ?? 'id';

  const selectedJoinId =
    joinsForSelectedChild.find((j) => j.foreignKeyName === foreignKeyName)?.id ??
    joinsForSelectedChild[0]?.id ??
    '';

  const errorsId = `${titleId}-errors`;
  const warningsId = `${titleId}-warnings`;
  const exprHintId = `${titleId}-expr-hint`;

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
    hasCrossTableErrors && (!childTable.trim() || childTable.trim() === parentTableKey);
  const joinInvalid =
    hasCrossTableErrors &&
    (childKeyColumns.length === 0 ||
      parentKeyColumns.length === 0 ||
      childKeyColumns.length !== parentKeyColumns.length);
  const childColInvalid =
    hasCrossTableErrors &&
    (!effectiveChildColumn.trim() ||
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

  const modeTabs: readonly TabItem<NumericRuleMode>[] = [
    {
      id: 'cross_table_sum',
      label: 'Cross-Table Sum',
      icon: <Sigma className="h-3.5 w-3.5" aria-hidden="true" />,
      disabled: !editable && mode !== 'cross_table_sum',
    },
    {
      id: 'algebraic',
      label: 'Algebraic',
      icon: <Calculator className="h-3.5 w-3.5" aria-hidden="true" />,
      disabled: !editable && mode !== 'algebraic',
    },
  ];

  const isUnsavedDialogVisible = unsavedOpen && editable && isDirty;
  const saveDisabledReason = !isValid
    ? (activeErrors[0] ?? 'Fix numeric rule validation errors before applying.')
    : undefined;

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
    <>
      <SlideOverDrawer
        open
        labelledBy={titleId}
        onClose={handleRequestClose}
        returnFocusRef={returnFocusRef}
        widthClassName="max-w-[520px]"
      >
        <Tabs
          tabs={modeTabs}
          activeTab={mode}
          onTabChange={handleModeChange}
          ariaLabel="Numeric rule mode"
          variant="segmented"
          className="flex min-h-0 flex-1 flex-col"
          panelClassName="space-y-5"
          renderHeader={(tabList) => (
            <div className="border-b border-outline px-5 pb-4 pt-5">
              <div className="flex items-start justify-between gap-3">
                <h2
                  id={titleId}
                  className="truncate text-base font-semibold tracking-tight text-ink"
                  title={`${mode === 'cross_table_sum' ? 'Configure Cross-Table Sum' : 'Configure Algebraic Formula'} — ${tableRule.table_name}.${columnRule.column}`}
                >
                  {mode === 'cross_table_sum'
                    ? `Configure Cross-Table Sum — ${tableRule.table_name}.${columnRule.column}`
                    : `Configure Algebraic Formula — ${tableRule.table_name}.${columnRule.column}`}
                </h2>
                <button
                  ref={closeButtonRef}
                  type="button"
                  onClick={handleRequestClose}
                  aria-label="Close numeric rule drawer"
                  className="rounded-md p-1 text-ink-muted transition-colors hover:bg-surface-muted hover:text-ink"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>

              <div className="mt-3">{tabList}</div>
            </div>
          )}
          renderPanel={(tabId) =>
            tabId === 'cross_table_sum' ? (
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
                    <ShieldCheck
                      className="h-3.5 w-3.5 shrink-0 text-emerald-700"
                      aria-hidden="true"
                    />
                    Runs before masked data is written to your destination.
                  </p>
                </div>

                {/* Child table */}
                <div>
                  <label
                    htmlFor={`${titleId}-child-table`}
                    className="mb-1.5 block text-xs font-medium text-ink"
                  >
                    Child table
                  </label>
                  <Select
                    id={`${titleId}-child-table`}
                    value={childTable}
                    disabled={!editable || childTableOptions.length === 0}
                    invalid={childTableInvalid}
                    aria-describedby={childTableDescribedBy}
                    onChange={(e) => handleChildTableChange(e.target.value)}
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
                    htmlFor={`${titleId}-join-fk`}
                    className="mb-1.5 block text-xs font-medium text-ink"
                  >
                    Join relationship
                  </label>
                  <Select
                    id={`${titleId}-join-fk`}
                    value={selectedJoinId}
                    disabled={!editable || joinsForSelectedChild.length === 0}
                    invalid={joinInvalid}
                    aria-describedby={joinDescribedBy}
                    onChange={(e) => handleJoinChange(e.target.value)}
                    className="w-full rounded-md px-3 py-2 font-mono text-xs text-ink"
                  >
                    {joinsForSelectedChild.length === 0 ? (
                      <option value="">
                        {childKeyColumns.length > 0
                          ? `${childTableDisplay}.${childKeyColumns.join(', ')} → ${tableRule.table_name}.${parentKeyColumns.join(', ')}`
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
                    htmlFor={`${titleId}-child-col`}
                    className="mb-1.5 block text-xs font-medium text-ink"
                  >
                    Child numeric column
                  </label>
                  <Select
                    id={`${titleId}-child-col`}
                    value={effectiveChildColumn}
                    disabled={
                      !editable || (childNumericColumns.length === 0 && !hasSavedInvalidChildColumn)
                    }
                    invalid={childColInvalid}
                    aria-describedby={childColDescribedBy}
                    onChange={(e) => setChildColumn(e.target.value)}
                    className="w-full rounded-md px-3 py-2 font-mono text-xs text-ink"
                  >
                    {childNumericColumns.length === 0 && !hasSavedInvalidChildColumn ? (
                      <option value="">No numeric columns available</option>
                    ) : (
                      <>
                        {hasSavedInvalidChildColumn && (
                          <option value={effectiveChildColumn}>
                            {effectiveChildColumn} · unavailable
                          </option>
                        )}
                        {childNumericColumns.map((col) => (
                          <option key={col.name} value={col.name}>
                            {col.name} · {col.typeLabel} · {col.ruleLabel}
                          </option>
                        ))}
                      </>
                    )}
                  </Select>
                </div>

                {/* Empty group fallback */}
                <fieldset>
                  <legend className="mb-2 text-xs font-medium text-ink">
                    Empty group fallback
                  </legend>
                  <div className="flex items-center gap-6">
                    <label className="inline-flex cursor-pointer items-center gap-2 font-mono text-xs text-ink">
                      <input
                        type="radio"
                        name={`${titleId}-empty-group`}
                        value="zero"
                        checked={onEmptyGroup === 'zero'}
                        disabled={!editable}
                        onChange={() => setOnEmptyGroup('zero')}
                        className="h-4 w-4 accent-emerald-800"
                      />
                      0.00
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-2 font-mono text-xs text-ink">
                      <input
                        type="radio"
                        name={`${titleId}-empty-group`}
                        value="null"
                        checked={onEmptyGroup === 'null'}
                        disabled={!editable}
                        onChange={() => setOnEmptyGroup('null')}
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
                    htmlFor={`${titleId}-expr`}
                    className="mb-1.5 block text-xs font-medium text-ink"
                  >
                    Arithmetic formula
                  </label>
                  <TextArea
                    ref={exprInputRef}
                    id={`${titleId}-expr`}
                    rows={3}
                    value={expression}
                    disabled={!editable}
                    invalid={hasAlgebraicErrors}
                    aria-describedby={exprDescribedBy}
                    onChange={(e) => setExpression(e.target.value)}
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
                      htmlFor={`${titleId}-alg-null`}
                      className="mb-1.5 block text-xs font-medium text-ink"
                    >
                      On NULL sibling
                    </label>
                    <Select
                      id={`${titleId}-alg-null`}
                      value={algebraicOnNull}
                      disabled={!editable}
                      onChange={(e) => setAlgebraicOnNull(e.target.value as AlgebraicNullPolicy)}
                      className="w-full rounded-md px-2.5 py-2 text-xs text-ink"
                    >
                      <option value="propagate_null">Propagate NULL</option>
                      <option value="zero">Treat NULL as 0</option>
                    </Select>
                  </div>
                  <div>
                    <label
                      htmlFor={`${titleId}-div-zero`}
                      className="mb-1.5 block text-xs font-medium text-ink"
                    >
                      On divide by zero
                    </label>
                    <Select
                      id={`${titleId}-div-zero`}
                      value={onDivideByZero}
                      disabled={!editable}
                      onChange={(e) => setOnDivideByZero(e.target.value as DivisionByZeroBehavior)}
                      className="w-full rounded-md px-2.5 py-2 text-xs text-ink"
                    >
                      <option value="null">Return NULL</option>
                      <option value="error">Fail run</option>
                    </Select>
                  </div>
                </div>
              </>
            )
          }
          renderPanelsContainer={(panels) => (
            <ScrollableRegion
              axis="y"
              ariaLabelledBy={titleId}
              className="flex-1 space-y-5 px-5 py-4"
            >
              {panels}

              {/* Preserve source NULLs */}
              <label className="flex cursor-pointer items-center gap-2 text-xs text-ink">
                <input
                  type="checkbox"
                  checked={preserveNulls}
                  disabled={!editable}
                  onChange={(e) => setPreserveNulls(e.target.checked)}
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
              <div>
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
                    <p className="mt-1 text-rose-700/80">Use Refresh preview below to try again.</p>
                  </div>
                ) : (
                  <>
                    {activePreviewWarnings.length > 0 && (
                      <div
                        role="status"
                        className="mb-2 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
                      >
                        <Info
                          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                          aria-hidden="true"
                        />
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
            </ScrollableRegion>
          )}
        />

        {/* Sticky footer */}
        <div className="flex items-center justify-between border-t border-outline bg-white px-5 py-3.5">
          <SoftDisabledButton
            pending={previewState.fetching}
            disabled={!canPreview || !isValid}
            pendingAriaLabel="Refreshing preview"
            onClick={() => setPreviewRefreshNonce((n) => n + 1)}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-800 transition-colors hover:text-emerald-950"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${previewState.fetching ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            Refresh preview
          </SoftDisabledButton>
          <div className="flex items-center gap-2">
            <OutlinedButton onClick={handleRequestClose}>Cancel</OutlinedButton>
            <ActionButton onClick={handleApply} disabled={!editable || !isValid}>
              Apply rule
            </ActionButton>
          </div>
        </div>
      </SlideOverDrawer>

      <UnsavedChangesDialog
        open={isUnsavedDialogVisible}
        title="Discard numeric rule changes?"
        description="You have unsaved changes to this numeric rule configuration."
        discardLabel="Discard changes"
        saveLabel="Apply and close"
        canSave={isValid}
        saveDisabledReason={saveDisabledReason}
        saving={false}
        saveError={null}
        returnFocusRef={closeButtonRef}
        onStay={() => setUnsavedOpen(false)}
        onSaveAndContinue={handleApply}
        onDiscard={() => {
          setUnsavedOpen(false);
          onClose();
        }}
      />
    </>
  );
}
