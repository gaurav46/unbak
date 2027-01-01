import type { PolicyColumnRule, PolicyTableRule } from '../api/types';

export type PreviewTableRuleSource = Pick<
  PolicyTableRule,
  | 'schema_name'
  | 'table_name'
  | 'mode'
  | 'incremental'
  | 'entity_type'
  | 'entity_key_column'
  | 'where_filter'
  | 'rows'
>;

/**
 * Normalize an optional table-level `where_filter` predicate by trimming whitespace.
 * Returns `null` when unset or blank.
 */
export function normalizeTableWhereFilter(whereFilter: string | null | undefined): string | null {
  const trimmed = whereFilter?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

/**
 * Build the `table_rule` payload sent to `POST /policies/{id}/preview`.
 * Shared by `useTablePreview` and `useColumnPreview` so both preview hooks
 * propagate table-level `where_filter` and metadata identically.
 */
export function buildPreviewTableRule(
  tableRule: PreviewTableRuleSource,
  columns: readonly PolicyColumnRule[],
): PolicyTableRule {
  const trimmedWhereFilter = normalizeTableWhereFilter(tableRule.where_filter);
  return {
    schema_name: tableRule.schema_name,
    table_name: tableRule.table_name,
    ...(tableRule.mode !== undefined ? { mode: tableRule.mode } : {}),
    ...(tableRule.incremental !== undefined ? { incremental: tableRule.incremental } : {}),
    entity_type: tableRule.entity_type ?? null,
    entity_key_column: tableRule.entity_key_column ?? null,
    ...(trimmedWhereFilter !== null ? { where_filter: trimmedWhereFilter } : {}),
    columns: [...columns],
    rows: tableRule.rows ?? [],
  };
}
