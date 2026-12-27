import type {
  CatalogTable,
  ColumnAction,
  ColumnFkInheritanceDto,
  PolicyColumnRule,
  PolicyDefinition,
  PolicyPrivacySummaryResponse,
  PolicyVirtualForeignKey,
  TransformParams,
} from '../api/types';

export interface ColumnKeyRole {
  isPrimaryKey: boolean;
  isPhysicalFk: boolean;
  isVirtualFk: boolean;
  physicalFkTarget?: string;
  virtualFkName?: string;
}

export interface FkPropagationSummaryStats {
  inheritedCount: number;
  overriddenCount: number;
  conflictCount: number;
  totalFkCount: number;
  virtualFkCount: number;
}

export interface OrphanedVirtualForeignKey {
  edge: PolicyVirtualForeignKey;
  index: number;
  missingTables: string[];
}

export function fkColumnKey(tableRef: string, columnName: string): string {
  return `${tableRef}\0${columnName}`;
}

/**
 * Returns the deduplicated list of `schema.table` references referenced by `vfk`
 * that are not present in `includedTableRefs`.
 */
export function getOrphanedVirtualFkMissingTables(
  vfk: PolicyVirtualForeignKey,
  includedTableRefs: ReadonlyMap<string, unknown> | ReadonlySet<string>,
): string[] {
  const missing: string[] = [];
  const childRef = `${vfk.child_schema}.${vfk.child_table}`;
  if (!includedTableRefs.has(childRef)) {
    missing.push(childRef);
  }
  const parentRef = `${vfk.parent_schema}.${vfk.parent_table}`;
  if (parentRef !== childRef && !includedTableRefs.has(parentRef)) {
    missing.push(parentRef);
  }
  return missing;
}

/**
 * Returns all virtual foreign keys that reference at least one table not currently
 * included in `includedTableRefs`.
 */
export function findOrphanedVirtualForeignKeys(
  vfks: readonly PolicyVirtualForeignKey[],
  includedTableRefs: ReadonlyMap<string, unknown> | ReadonlySet<string>,
): OrphanedVirtualForeignKey[] {
  const orphaned: OrphanedVirtualForeignKey[] = [];
  for (let index = 0; index < vfks.length; index += 1) {
    const edge = vfks[index];
    if (!edge) continue;
    const missingTables = getOrphanedVirtualFkMissingTables(edge, includedTableRefs);
    if (missingTables.length > 0) {
      orphaned.push({ edge, index, missingTables });
    }
  }
  return orphaned;
}

/**
 * Returns all policy-level and legacy subsetting-level virtual foreign keys.
 */
export function getEffectiveVirtualForeignKeys(
  definition: PolicyDefinition | null | undefined,
): PolicyVirtualForeignKey[] {
  if (!definition) return [];
  return [
    ...(definition.virtual_foreign_keys ?? []),
    ...(definition.subsetting?.virtual_foreign_keys ?? []),
  ];
}

/**
 * Builds a lookup map of `tableRef\0columnName -> ColumnFkInheritanceDto` from a
 * server `PolicyPrivacySummaryResponse`.
 */
export function buildFkInheritanceMap(
  summary: PolicyPrivacySummaryResponse | null | undefined,
): Map<string, ColumnFkInheritanceDto> {
  const map = new Map<string, ColumnFkInheritanceDto>();
  if (!summary || !Array.isArray(summary.columns)) return map;
  for (const col of summary.columns) {
    if (col.fk_inheritance) {
      map.set(fkColumnKey(col.table_ref, col.column_name), col.fk_inheritance);
    }
  }
  return map;
}

/**
 * Builds a lookup map of `tableRef\0columnName -> ColumnKeyRole` from the catalog schema
 * and policy-level/legacy virtual foreign keys.
 */
export function buildCatalogKeyRoleMap(
  catalogTables: readonly CatalogTable[],
  definition: PolicyDefinition | null | undefined,
): Map<string, ColumnKeyRole> {
  const map = new Map<string, ColumnKeyRole>();
  const ensure = (key: string): ColumnKeyRole => {
    let entry = map.get(key);
    if (!entry) {
      entry = { isPrimaryKey: false, isPhysicalFk: false, isVirtualFk: false };
      map.set(key, entry);
    }
    return entry;
  };

  for (const tbl of catalogTables) {
    const tableRef = `${tbl.schema_name}.${tbl.table_name}`;
    const pkSet = new Set(tbl.primary_key ?? []);
    for (const col of tbl.columns) {
      if (col.is_primary_key || pkSet.has(col.name)) {
        ensure(fkColumnKey(tableRef, col.name)).isPrimaryKey = true;
      }
    }
    for (const fk of tbl.foreign_keys ?? []) {
      const parentRef = `${fk.referenced_schema}.${fk.referenced_table}`;
      for (let i = 0; i < fk.columns.length; i += 1) {
        const childCol = fk.columns[i];
        const parentCol = fk.referenced_columns[i];
        if (!childCol) continue;
        const role = ensure(fkColumnKey(tableRef, childCol));
        role.isPhysicalFk = true;
        if (parentCol) {
          role.physicalFkTarget = `${parentRef}.${parentCol}`;
        }
      }
    }
  }

  for (const vfk of getEffectiveVirtualForeignKeys(definition)) {
    const childRef = `${vfk.child_schema}.${vfk.child_table}`;
    for (const childCol of vfk.child_columns) {
      if (!childCol) continue;
      const role = ensure(fkColumnKey(childRef, childCol));
      role.isVirtualFk = true;
      role.virtualFkName = vfk.name;
    }
  }

  return map;
}

function isPropagatableRule(rule: PolicyColumnRule): boolean {
  if (rule.action === 'tokenize') return true;
  if (rule.action === 'character_scramble') {
    const params = rule.transform_params;
    const consistent = params?.consistent !== false;
    const hasConsistentWith = Boolean(params?.consistent_with?.trim());
    return consistent && !hasConsistentWith;
  }
  return false;
}

function paramsEqual(
  a: TransformParams | null | undefined,
  b: TransformParams | null | undefined,
): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function rulesMatch(
  child: PolicyColumnRule,
  inheritedAction: ColumnAction,
  inheritedKeyName: string | null,
  inheritedParams: TransformParams | null,
): boolean {
  return (
    child.action === inheritedAction &&
    (child.key_name ?? null) === inheritedKeyName &&
    paramsEqual(child.transform_params, inheritedParams)
  );
}

interface PropagatedSource {
  sourceSchema: string;
  sourceTable: string;
  sourceColumn: string;
  action: ColumnAction;
  keyName: string | null;
  transformParams: TransformParams | null;
}

interface FkEdge {
  constraintName: string;
  isVirtual: boolean;
  childSchema: string;
  childTable: string;
  childColumn: string;
  parentSchema: string;
  parentTable: string;
  parentColumn: string;
}

/**
 * Pure client/mock mirror of `crates/unbak-server/src/privacy.rs::resolve_policy_fk_inheritance`.
 * Used by MSW handlers and as an immediate optimistic fallback in `PolicyEditorScreen`
 * while the debounced server `privacy-summary` query is in flight.
 */
export function resolvePolicyFkInheritance(
  definition: PolicyDefinition,
  catalogTables: readonly CatalogTable[],
): Map<string, ColumnFkInheritanceDto> {
  const result = new Map<string, ColumnFkInheritanceDto>();
  const activeTables = new Map<string, Map<string, PolicyColumnRule>>();

  for (const tbl of definition.tables) {
    if ((tbl.mode ?? 'de_identify') !== 'de_identify') continue;
    const tableRef = `${tbl.schema_name}.${tbl.table_name}`;
    const cols = new Map<string, PolicyColumnRule>();
    for (const col of tbl.columns) {
      cols.set(col.column, col);
    }
    activeTables.set(tableRef, cols);
  }

  const edges: FkEdge[] = [];
  for (const tbl of catalogTables) {
    const childRef = `${tbl.schema_name}.${tbl.table_name}`;
    if (!activeTables.has(childRef)) continue;
    for (const fk of tbl.foreign_keys ?? []) {
      const parentRef = `${fk.referenced_schema}.${fk.referenced_table}`;
      if (!activeTables.has(parentRef)) continue;
      if (fk.columns.length !== fk.referenced_columns.length) continue;
      for (let i = 0; i < fk.columns.length; i += 1) {
        const childColumn = fk.columns[i];
        const parentColumn = fk.referenced_columns[i];
        if (!childColumn || !parentColumn) continue;
        edges.push({
          constraintName: fk.constraint_name,
          isVirtual: false,
          childSchema: tbl.schema_name,
          childTable: tbl.table_name,
          childColumn,
          parentSchema: fk.referenced_schema,
          parentTable: fk.referenced_table,
          parentColumn,
        });
      }
    }
  }

  for (const vfk of getEffectiveVirtualForeignKeys(definition)) {
    const childRef = `${vfk.child_schema}.${vfk.child_table}`;
    const parentRef = `${vfk.parent_schema}.${vfk.parent_table}`;
    if (!activeTables.has(childRef) || !activeTables.has(parentRef)) continue;
    if (vfk.child_columns.length !== vfk.parent_columns.length) continue;
    for (let i = 0; i < vfk.child_columns.length; i += 1) {
      const childColumn = vfk.child_columns[i];
      const parentColumn = vfk.parent_columns[i];
      if (!childColumn || !parentColumn) continue;
      edges.push({
        constraintName: vfk.name,
        isVirtual: true,
        childSchema: vfk.child_schema,
        childTable: vfk.child_table,
        childColumn,
        parentSchema: vfk.parent_schema,
        parentTable: vfk.parent_table,
        parentColumn,
      });
    }
  }

  // Seed direct propagatable rules on active tables
  const effectiveSource = new Map<string, PropagatedSource>();
  for (const tbl of definition.tables) {
    if ((tbl.mode ?? 'de_identify') !== 'de_identify') continue;
    const tableRef = `${tbl.schema_name}.${tbl.table_name}`;
    for (const col of tbl.columns) {
      if (isPropagatableRule(col)) {
        effectiveSource.set(fkColumnKey(tableRef, col.column), {
          sourceSchema: tbl.schema_name,
          sourceTable: tbl.table_name,
          sourceColumn: col.column,
          action: col.action,
          keyName: col.key_name ?? null,
          transformParams: col.transform_params ?? null,
        });
      }
    }
  }

  const maxIterations = Math.max(1, edges.length + 1);
  for (let iter = 0; iter < maxIterations; iter += 1) {
    let changed = false;
    for (const edge of edges) {
      const parentRef = `${edge.parentSchema}.${edge.parentTable}`;
      const childRef = `${edge.childSchema}.${edge.childTable}`;
      const parentKey = fkColumnKey(parentRef, edge.parentColumn);
      const childKey = fkColumnKey(childRef, edge.childColumn);

      const parentSrc = effectiveSource.get(parentKey);
      if (!parentSrc) continue;

      const childCols = activeTables.get(childRef);
      const childRule = childCols?.get(edge.childColumn);
      if (!childRule || childRule.action === 'drop') continue;

      const existing = result.get(childKey);
      if (existing) {
        const sameGenerator =
          existing.inherited_action === parentSrc.action &&
          (existing.inherited_key_name ?? null) === parentSrc.keyName &&
          paramsEqual(existing.inherited_transform_params, parentSrc.transformParams);
        if (!sameGenerator && existing.status !== 'overridden' && existing.status !== 'conflict') {
          result.set(childKey, {
            ...existing,
            status: 'conflict',
            conflict_reason: `Conflicting generators inherited from ${existing.source_table_ref}.${existing.source_column} and ${parentSrc.sourceSchema}.${parentSrc.sourceTable}.${parentSrc.sourceColumn}`,
          });
          changed = true;
        }
        continue;
      }

      const sourceTableRef = `${parentSrc.sourceSchema}.${parentSrc.sourceTable}`;
      const baseDto: Omit<ColumnFkInheritanceDto, 'status' | 'conflict_reason'> = {
        source_schema: parentSrc.sourceSchema,
        source_table: parentSrc.sourceTable,
        source_table_ref: sourceTableRef,
        source_column: parentSrc.sourceColumn,
        constraint_name: edge.constraintName,
        is_virtual: edge.isVirtual,
        inherited_action: parentSrc.action,
        inherited_key_name: parentSrc.keyName,
        inherited_transform_params: parentSrc.transformParams,
      };

      if (childRule.fk_override) {
        result.set(childKey, { ...baseDto, status: 'overridden' });
        changed = true;
        continue;
      }

      if (
        childRule.action === 'keep' ||
        rulesMatch(childRule, parentSrc.action, parentSrc.keyName, parentSrc.transformParams)
      ) {
        result.set(childKey, { ...baseDto, status: 'inherited' });
        if (!effectiveSource.has(childKey)) {
          effectiveSource.set(childKey, parentSrc);
        }
        changed = true;
        continue;
      }

      result.set(childKey, {
        ...baseDto,
        status: 'conflict',
        conflict_reason: `Explicit action \`${childRule.action}\` conflicts with inherited \`${parentSrc.action}\` from ${sourceTableRef}.${parentSrc.sourceColumn}. Set an explicit override or revert to inherited.`,
      });
      changed = true;
    }
    if (!changed) break;
  }

  return result;
}

export function summarizeFkInheritance(
  inheritanceMap: ReadonlyMap<string, ColumnFkInheritanceDto>,
  virtualFkCount: number,
): FkPropagationSummaryStats {
  let inheritedCount = 0;
  let overriddenCount = 0;
  let conflictCount = 0;
  for (const item of inheritanceMap.values()) {
    if (item.status === 'inherited') inheritedCount += 1;
    else if (item.status === 'overridden') overriddenCount += 1;
    else if (item.status === 'conflict') conflictCount += 1;
  }
  return {
    inheritedCount,
    overriddenCount,
    conflictCount,
    totalFkCount: inheritedCount + overriddenCount + conflictCount,
    virtualFkCount,
  };
}
