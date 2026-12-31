import type {
  PolicyColumnOrigin,
  PolicyColumnRule,
  PolicyDefinition,
  PolicyRowRule,
  PolicyTableRule,
} from '../api/types';

export type PolicyInheritanceOriginMap = ReadonlyMap<string, PolicyColumnOrigin>;

export interface InheritanceColumnRef {
  readonly tableKey: string;
  readonly column: string;
}

export interface InheritanceEditReadinessInput {
  readonly isLinkedChild: boolean;
  readonly isLoading: boolean;
  readonly isError: boolean;
  readonly hasData: boolean;
}

export type InheritanceEditReadiness =
  | { readonly status: 'not_applicable' }
  | { readonly status: 'loading'; readonly reason: string }
  | { readonly status: 'error'; readonly reason: string }
  | { readonly status: 'ready' };

export interface PartitionedBulkTargets<T> {
  readonly eligible: T[];
  readonly skippedLocked: T[];
}

const INHERITANCE_LOADING_REASON =
  'Parent inheritance rules are still loading. Rule editing is locked until parent locks finish loading.';

const INHERITANCE_ERROR_REASON =
  'Unable to load parent inheritance rules. Retry loading inheritance data before editing this child policy.';

export function normalizeInheritanceTableKey(tableKey: string): string {
  return tableKey.trim().toLowerCase();
}

export function inheritanceColumnKey(tableKey: string, column: string): string {
  return `${normalizeInheritanceTableKey(tableKey)}.${column.trim().toLowerCase()}`;
}

export function isPolicyColumnOriginLocked(origin: PolicyColumnOrigin | undefined): boolean {
  return origin?.origin === 'locked_by_parent';
}

export function buildPolicyInheritanceOriginMap(
  origins: readonly PolicyColumnOrigin[] | null | undefined,
): Map<string, PolicyColumnOrigin> {
  const map = new Map<string, PolicyColumnOrigin>();
  if (!origins) return map;
  for (const item of origins) {
    const tKey = `${item.schema_name}.${item.table_name}`;
    map.set(inheritanceColumnKey(tKey, item.column), item);
  }
  return map;
}

export function isColumnLockedByParent(
  origins: PolicyInheritanceOriginMap | undefined,
  tableKey: string,
  column: string,
): boolean {
  if (!origins || origins.size === 0) return false;
  const normalizedTable = normalizeInheritanceTableKey(tableKey);
  const normalizedColumn = column.trim().toLowerCase();
  const direct =
    origins.get(`${normalizedTable}.${normalizedColumn}`) ??
    origins.get(`${tableKey}\0${column}`) ??
    origins.get(`${normalizedTable}\0${normalizedColumn}`);
  if (direct !== undefined) {
    return isPolicyColumnOriginLocked(direct);
  }
  for (const origin of origins.values()) {
    if (origin.origin !== 'locked_by_parent') continue;
    if (
      normalizeInheritanceTableKey(`${origin.schema_name}.${origin.table_name}`) ===
        normalizedTable &&
      origin.column.trim().toLowerCase() === normalizedColumn
    ) {
      return true;
    }
  }
  return false;
}

export function getTableLockedColumns(
  origins: PolicyInheritanceOriginMap | undefined,
  tableKey: string,
): string[] {
  if (!origins || origins.size === 0) return [];
  const normalizedTarget = normalizeInheritanceTableKey(tableKey);
  const locked: string[] = [];
  for (const origin of origins.values()) {
    if (origin.origin !== 'locked_by_parent') continue;
    const originTableKey = normalizeInheritanceTableKey(
      `${origin.schema_name}.${origin.table_name}`,
    );
    if (originTableKey === normalizedTarget) {
      locked.push(origin.column);
    }
  }
  return locked.sort((a, b) => a.localeCompare(b));
}

export function isTableLockedByParent(
  origins: PolicyInheritanceOriginMap | undefined,
  tableKey: string,
): boolean {
  return getTableLockedColumns(origins, tableKey).length > 0;
}

function formatLockedColumnList(columns: readonly string[]): string {
  if (columns.length === 1) return `column \`${columns[0]}\``;
  if (columns.length === 2) return `columns \`${columns[0]}\` and \`${columns[1]}\``;
  return `${columns.length} columns (including \`${columns[0]}\`)`;
}

export function getTableExcludeLockReason(
  origins: PolicyInheritanceOriginMap | undefined,
  tableKey: string,
): string | null {
  const lockedColumns = getTableLockedColumns(origins, tableKey);
  if (lockedColumns.length === 0) return null;
  return `Cannot exclude table ${tableKey} because ${formatLockedColumnList(lockedColumns)} ${lockedColumns.length === 1 ? 'is' : 'are'} locked by the parent policy.`;
}

export function getTableModeLockReason(
  origins: PolicyInheritanceOriginMap | undefined,
  tableKey: string,
): string | null {
  const lockedColumns = getTableLockedColumns(origins, tableKey);
  if (lockedColumns.length === 0) return null;
  return `Cannot change table mode on ${tableKey} because ${formatLockedColumnList(lockedColumns)} ${lockedColumns.length === 1 ? 'is' : 'are'} locked by the parent policy.`;
}

export function getRowOverrideLockReason(tableKey: string, column: string): string {
  return `Row override on ${tableKey}.${column} is forbidden because the column is locked by the parent policy.`;
}

export function canAddRowOverrideForColumn(
  origins: PolicyInheritanceOriginMap | undefined,
  tableKey: string,
  column: string,
): boolean {
  return !isColumnLockedByParent(origins, tableKey, column);
}

export function isRowRuleLockedByParent(
  origins: PolicyInheritanceOriginMap | undefined,
  tableKey: string,
  rowRule: PolicyRowRule,
): boolean {
  if (!origins || origins.size === 0) return false;
  for (const colName of Object.keys(rowRule.column_overrides ?? {})) {
    if (isColumnLockedByParent(origins, tableKey, colName)) {
      return true;
    }
  }
  return false;
}

export function partitionBulkTargetsByParentLock<T>(
  targets: readonly T[],
  getColumnRef: (target: T) => InheritanceColumnRef,
  origins: PolicyInheritanceOriginMap | undefined,
): PartitionedBulkTargets<T> {
  if (!origins || origins.size === 0) {
    return { eligible: [...targets], skippedLocked: [] };
  }
  const eligible: T[] = [];
  const skippedLocked: T[] = [];
  for (const target of targets) {
    const ref = getColumnRef(target);
    if (isColumnLockedByParent(origins, ref.tableKey, ref.column)) {
      skippedLocked.push(target);
    } else {
      eligible.push(target);
    }
  }
  return { eligible, skippedLocked };
}

export function formatSkippedLockedColumnsPhrase(count: number): string {
  if (count <= 0) return '';
  return `${count} parent-locked ${count === 1 ? 'column' : 'columns'}`;
}

export function getInheritanceEditReadiness(
  input: InheritanceEditReadinessInput,
): InheritanceEditReadiness {
  if (!input.isLinkedChild) {
    return { status: 'not_applicable' };
  }
  if (input.hasData) {
    return { status: 'ready' };
  }
  if (input.isError) {
    return { status: 'error', reason: INHERITANCE_ERROR_REASON };
  }
  return { status: 'loading', reason: INHERITANCE_LOADING_REASON };
}

export function isInheritanceEditBlocked(readiness: InheritanceEditReadiness): boolean {
  return readiness.status === 'loading' || readiness.status === 'error';
}

function columnRuleMatchesParent(
  col: PolicyColumnRule | undefined,
  parent: PolicyColumnRule | null | undefined,
): boolean {
  if (!col && !parent) return true;
  if (!col || !parent) return false;
  return (
    col.action === parent.action &&
    (col.key_name ?? null) === (parent.key_name ?? null) &&
    (col.preset_id ?? null) === (parent.preset_id ?? null) &&
    (col.output_name ?? null) === (parent.output_name ?? null) &&
    (col.comment ?? null) === (parent.comment ?? null) &&
    (col.classification ?? null) === (parent.classification ?? null) &&
    JSON.stringify(col.transform_params ?? null) === JSON.stringify(parent.transform_params ?? null)
  );
}

export function findImportedParentLockConflicts(
  imported: PolicyDefinition,
  origins: PolicyInheritanceOriginMap | undefined,
  currentTables: readonly PolicyTableRule[],
): string[] {
  if (!origins || origins.size === 0) return [];

  const importedTableByKey = new Map<string, PolicyTableRule>();
  for (const table of imported.tables) {
    importedTableByKey.set(
      normalizeInheritanceTableKey(`${table.schema_name}.${table.table_name}`),
      table,
    );
  }

  const currentModeByKey = new Map<string, string>();
  for (const table of currentTables) {
    currentModeByKey.set(
      normalizeInheritanceTableKey(`${table.schema_name}.${table.table_name}`),
      table.mode ?? 'de_identify',
    );
  }

  const conflicts: string[] = [];
  const checkedLockedTables = new Set<string>();

  for (const origin of origins.values()) {
    if (origin.origin !== 'locked_by_parent') continue;
    const displayTableKey = `${origin.schema_name}.${origin.table_name}`;
    const normTableKey = normalizeInheritanceTableKey(displayTableKey);
    const importedTable = importedTableByKey.get(normTableKey);

    if (!importedTable) {
      if (!checkedLockedTables.has(normTableKey)) {
        checkedLockedTables.add(normTableKey);
        conflicts.push(
          getTableExcludeLockReason(origins, displayTableKey) ??
            `Cannot exclude table ${displayTableKey} because it has parent-locked columns.`,
        );
      }
      continue;
    }

    if (!checkedLockedTables.has(normTableKey)) {
      checkedLockedTables.add(normTableKey);
      const currentMode = currentModeByKey.get(normTableKey);
      const importedMode = importedTable.mode ?? 'de_identify';
      if (currentMode !== undefined && importedMode !== currentMode) {
        conflicts.push(
          getTableModeLockReason(origins, displayTableKey) ??
            `Cannot change table mode on ${displayTableKey} because it has parent-locked columns.`,
        );
      }
    }

    const normCol = origin.column.trim().toLowerCase();
    const importedCol = importedTable.columns.find(
      (c) => c.column.trim().toLowerCase() === normCol,
    );
    if (
      !importedCol ||
      (origin.parent_rule && !columnRuleMatchesParent(importedCol, origin.parent_rule))
    ) {
      conflicts.push(
        `Column ${displayTableKey}.${origin.column} is locked by the parent policy and cannot be removed or modified.`,
      );
    }

    for (const rowRule of importedTable.rows ?? []) {
      const hasLockedOverride = Object.keys(rowRule.column_overrides ?? {}).some(
        (overrideCol) => overrideCol.trim().toLowerCase() === normCol,
      );
      if (hasLockedOverride) {
        conflicts.push(getRowOverrideLockReason(displayTableKey, origin.column));
        break;
      }
    }
  }

  return conflicts;
}
