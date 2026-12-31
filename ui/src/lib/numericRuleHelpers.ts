import type {
  AlgebraicNullPolicy,
  CatalogColumn,
  CatalogTable,
  DivisionByZeroBehavior,
  EmptyGroupFallback,
  PolicyTableRule,
  PolicyVirtualForeignKey,
  TransformParams,
} from '../api/types';
import type { TableColumnOption } from '../components/LeafTransformParamsEditor';
import { isNumericColumnType, resolveColumnOutputType } from './algebraicParser';
import { formatColumnActionLabel } from './transformParams';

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
