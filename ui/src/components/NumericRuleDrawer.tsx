import { useId, useMemo, useRef, useState } from 'react';
import { Calculator, RefreshCw, Sigma, X } from 'lucide-react';
import type {
  AlgebraicNullPolicy,
  CatalogTable,
  ClassificationLabel,
  DivisionByZeroBehavior,
  EmptyGroupFallback,
  PolicyColumnRule,
  PolicyEnvironment,
  PolicyTableRule,
  PolicyVirtualForeignKey,
} from '../api/types';
import { validateAlgebraicExpression, validateCrossTableSumConfig } from '../lib/algebraicParser';
import {
  buildNumericTransformParams,
  buildParentCatalogColumnsMap,
  discoverParentJoinOptions,
  formatNumericTableKey,
  getChildNumericColumns,
  resolveEffectiveChildColumn,
  type NumericRuleDraftValues,
  type NumericRuleMode,
} from '../lib/numericRuleHelpers';
import { ActionButton, OutlinedButton, SoftDisabledButton } from './FormControls';
import { NumericRuleEditorSection } from './NumericRuleEditorSection';
import { ScrollableRegion } from './ScrollableRegion';
import { SlideOverDrawer } from './SlideOverDrawer';
import { Tabs, type TabItem } from './Tabs';
import { UnsavedChangesDialog } from './UnsavedChangesDialog';

const EMPTY_STRING_LIST: string[] = [];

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
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const exprInputRef = useRef<HTMLTextAreaElement | null>(null);

  const initialMode: NumericRuleMode =
    columnRule.action === 'cross_table_sum' ? 'cross_table_sum' : 'algebraic';
  const parentTableKey = formatNumericTableKey(tableRule.schema_name, tableRule.table_name);

  // Discover all FK relationships (catalog + virtual) pointing to this parent table.
  const joinOptions = useMemo(
    () =>
      discoverParentJoinOptions({
        parentTableKey,
        parentTableName: tableRule.table_name,
        allTables,
        catalogTables,
        virtualForeignKeys,
      }),
    [parentTableKey, tableRule.table_name, allTables, catalogTables, virtualForeignKeys],
  );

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
    () =>
      getChildNumericColumns({
        childTable: initChildTable,
        childKeyColumns: initChildKeyCols,
        allTables,
        catalogTables,
      }),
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
  const [previewFetching, setPreviewFetching] = useState(false);

  // Numeric columns on the selected child table.
  const childNumericColumns = useMemo(
    () =>
      getChildNumericColumns({
        childTable,
        childKeyColumns,
        allTables,
        catalogTables,
      }),
    [childTable, childKeyColumns, allTables, catalogTables],
  );

  // Auto-select first numeric column when childTable changes and current childColumn isn't present.
  const effectiveChildColumn = useMemo(
    () => resolveEffectiveChildColumn(childColumn, childNumericColumns),
    [childColumn, childNumericColumns],
  );

  // Catalog columns map for the current parent table (used in Algebraic mode).
  const parentCatalogColumns = useMemo(
    () => buildParentCatalogColumnsMap({ parentTableKey, catalogTables }),
    [parentTableKey, catalogTables],
  );

  const draftValues = useMemo<NumericRuleDraftValues>(
    () => ({
      childTable,
      childColumn: effectiveChildColumn,
      childKeyColumns,
      parentKeyColumns,
      foreignKeyName,
      onEmptyGroup,
      expression,
      algebraicOnNull,
      onDivideByZero,
      preserveNulls,
    }),
    [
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
    ],
  );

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

  const activeErrors =
    mode === 'cross_table_sum' ? crossTableValidation.errors : algebraicValidation.errors;
  const isValid =
    mode === 'cross_table_sum' ? crossTableValidation.valid : algebraicValidation.valid;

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

  const isUnsavedDialogVisible = unsavedOpen && editable && isDirty;
  const saveDisabledReason = !isValid
    ? (activeErrors[0] ?? 'Fix numeric rule validation errors before applying.')
    : undefined;

  const handleChangeValues = (patch: Partial<NumericRuleDraftValues>) => {
    if (patch.childTable !== undefined) setChildTable(patch.childTable);
    if (patch.childColumn !== undefined) setChildColumn(patch.childColumn);
    if (patch.childKeyColumns !== undefined) setChildKeyColumns(patch.childKeyColumns);
    if (patch.parentKeyColumns !== undefined) setParentKeyColumns(patch.parentKeyColumns);
    if (patch.foreignKeyName !== undefined) setForeignKeyName(patch.foreignKeyName);
    if (patch.onEmptyGroup !== undefined) setOnEmptyGroup(patch.onEmptyGroup);
    if (patch.expression !== undefined) setExpression(patch.expression);
    if (patch.algebraicOnNull !== undefined) setAlgebraicOnNull(patch.algebraicOnNull);
    if (patch.onDivideByZero !== undefined) setOnDivideByZero(patch.onDivideByZero);
    if (patch.preserveNulls !== undefined) setPreserveNulls(patch.preserveNulls);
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

  const handleModeChange = (nextMode: NumericRuleMode) => {
    if (!editable || nextMode === mode) return;
    setMode(nextMode);
  };

  const handleApply = () => {
    if (!editable || !isValid) return;
    const nextParams = buildNumericTransformParams(mode, draftValues, { trimExpression: true });
    setUnsavedOpen(false);
    onApply({
      action: mode,
      key_name: null,
      preset_id: null,
      transform_params: nextParams,
    });
    onClose();
  };

  const handleRequestClose = () => {
    if (editable && isDirty) {
      setUnsavedOpen(true);
      return;
    }
    onClose();
  };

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
            tabId === mode ? (
              <NumericRuleEditorSection
                policyId={policyId}
                snapshotId={snapshotId}
                environment={environment}
                tableRule={tableRule}
                columnRule={columnRule}
                mode={mode}
                values={draftValues}
                joinOptions={joinOptions}
                childNumericColumns={childNumericColumns}
                parentCatalogColumns={parentCatalogColumns}
                algebraicValidation={algebraicValidation}
                crossTableValidation={crossTableValidation}
                editable={editable}
                canPreview={canPreview}
                showLivePreview
                showRefreshHint
                previewRefreshNonce={previewRefreshNonce}
                onPreviewFetchingChange={setPreviewFetching}
                exprInputRef={exprInputRef}
                onChangeValues={handleChangeValues}
                onSelectChildTable={handleChildTableChange}
                onSelectJoin={handleJoinChange}
              />
            ) : null
          }
          renderPanelsContainer={(panels) => (
            <ScrollableRegion
              axis="y"
              ariaLabelledBy={titleId}
              className="flex-1 space-y-5 px-5 py-4"
            >
              {panels}
            </ScrollableRegion>
          )}
        />

        {/* Sticky footer */}
        <div className="flex items-center justify-between border-t border-outline bg-white px-5 py-3.5">
          <SoftDisabledButton
            pending={previewFetching}
            disabled={!canPreview || !isValid}
            pendingAriaLabel="Refreshing preview"
            onClick={() => setPreviewRefreshNonce((n) => n + 1)}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-800 transition-colors hover:text-emerald-950"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${previewFetching ? 'animate-spin' : ''}`}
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
