import type {
  CatalogTable,
  ColumnAction,
  ColumnFkInheritanceDto,
  PolicyColumnRule,
  PolicyDefinition,
  PolicyPrivacySummaryResponse,
  PolicyVirtualForeignKey,
  TableMode,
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

function emitsSourceRows(mode: TableMode | undefined): boolean {
  const resolved = mode ?? 'de_identify';
  return resolved === 'de_identify' || resolved === 'incremental';
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAllNullishObject(value: Record<string, unknown>): boolean {
  for (const key in value) {
    if (Object.hasOwn(value, key) && value[key] !== undefined && value[key] !== null) {
      return false;
    }
  }
  return true;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  const left = a ?? null;
  const right = b ?? null;
  if (left === right) return true;
  if (
    typeof left === 'number' &&
    typeof right === 'number' &&
    Number.isNaN(left) &&
    Number.isNaN(right)
  ) {
    return true;
  }
  if (left === null || right === null) return false;

  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!valuesEqual(left[i], right[i])) return false;
    }
    return true;
  }

  if (isPlainObject(left) && isPlainObject(right)) {
    for (const key in left) {
      if (Object.hasOwn(left, key)) {
        if (!valuesEqual(left[key], right[key])) return false;
      }
    }
    for (const key in right) {
      if (Object.hasOwn(right, key) && !Object.hasOwn(left, key)) {
        if (right[key] !== undefined && right[key] !== null) return false;
      }
    }
    return true;
  }

  return false;
}

export function paramsEqual(
  a: TransformParams | null | undefined,
  b: TransformParams | null | undefined,
): boolean {
  if (a === b) return true;
  const left = a ?? null;
  const right = b ?? null;
  if (left === null && right === null) return true;
  if (left === null) return isPlainObject(right) && isAllNullishObject(right);
  if (right === null) return isPlainObject(left) && isAllNullishObject(left);
  return valuesEqual(left, right);
}

type CanonicalGenerator =
  | {
      readonly action: 'tokenize';
      readonly keyName: string | null;
      readonly formatPreserving: boolean;
    }
  | {
      readonly action: 'character_scramble';
      readonly keyName: string;
      readonly preserveCase: boolean;
    };

function toCanonicalGenerator(rule: PolicyColumnRule): CanonicalGenerator | null {
  if (rule.action === 'tokenize') {
    return {
      action: 'tokenize',
      keyName: normalizeOptionalString(rule.key_name),
      formatPreserving: rule.transform_params?.format_preserving === true,
    };
  }
  if (rule.action === 'character_scramble') {
    const params = rule.transform_params;
    if (params?.consistent !== true) return null;
    const keyName = normalizeOptionalString(rule.key_name);
    if (!keyName) return null;
    if (normalizeOptionalString(params.consistent_with) !== null) return null;
    return {
      action: 'character_scramble',
      keyName,
      preserveCase: params.preserve_case !== false,
    };
  }
  return null;
}

function canonicalGeneratorsEqual(a: CanonicalGenerator, b: CanonicalGenerator): boolean {
  if (a.action === 'tokenize' && b.action === 'tokenize') {
    return a.keyName === b.keyName && a.formatPreserving === b.formatPreserving;
  }
  if (a.action === 'character_scramble' && b.action === 'character_scramble') {
    return a.keyName === b.keyName && a.preserveCase === b.preserveCase;
  }
  return false;
}

function rulesMatch(child: PolicyColumnRule, parentGenerator: CanonicalGenerator): boolean {
  const childGenerator = toCanonicalGenerator(child);
  if (!childGenerator) return false;
  return canonicalGeneratorsEqual(childGenerator, parentGenerator);
}

interface PropagatedSource {
  sourceSchema: string;
  sourceTable: string;
  sourceColumn: string;
  action: ColumnAction;
  keyName: string | null;
  transformParams: TransformParams | null;
  generator: CanonicalGenerator;
}

function samePropagatedSource(a: PropagatedSource | undefined, b: PropagatedSource): boolean {
  if (!a) return false;
  return (
    a.sourceSchema === b.sourceSchema &&
    a.sourceTable === b.sourceTable &&
    a.sourceColumn === b.sourceColumn &&
    canonicalGeneratorsEqual(a.generator, b.generator) &&
    paramsEqual(a.transformParams, b.transformParams)
  );
}

interface IndexedFkEdge {
  constraintName: string;
  isVirtual: boolean;
  childRef: string;
  childColumn: string;
  childKey: string;
}

interface ActiveTableEntry {
  schemaName: string;
  tableName: string;
  columns: Map<string, PolicyColumnRule>;
}

/**
 * Compares two strings in Unicode scalar-value order, which is identical to
 * Rust's UTF-8 byte `str::cmp` (`Ord`) and avoids UTF-16 surrogate-pair
 * inversions between `U+E000..=U+FFFF` and `U+10000..=U+10FFFF`.
 */
function compareStringsUtf8(a: string, b: string): number {
  let i = 0;
  const minLen = Math.min(a.length, b.length);
  while (i < minLen) {
    const cuA = a.charCodeAt(i);
    const cuB = b.charCodeAt(i);
    if (cuA !== cuB) {
      const cpA = a.codePointAt(i) ?? cuA;
      const cpB = b.codePointAt(i) ?? cuB;
      return cpA < cpB ? -1 : 1;
    }
    i += 1;
  }
  return a.length - b.length;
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
  const activeTables = new Map<string, ActiveTableEntry>();

  for (const tbl of definition.tables) {
    if (!emitsSourceRows(tbl.mode)) continue;
    const tableRef = `${tbl.schema_name}.${tbl.table_name}`;
    const columns = new Map<string, PolicyColumnRule>();
    for (const col of tbl.columns) {
      columns.set(col.column, col);
    }
    activeTables.set(tableRef, {
      schemaName: tbl.schema_name,
      tableName: tbl.table_name,
      columns,
    });
  }

  const cycleBreakEdges = new Set<string>();
  for (const edge of definition.subsetting?.cycle_break_edges ?? []) {
    cycleBreakEdges.add(
      fkColumnKey(`${edge.from_schema}.${edge.from_table}`, edge.constraint_name),
    );
  }

  const adjacency = new Map<string, IndexedFkEdge[]>();
  const addOutgoingEdge = (parentKey: string, edge: IndexedFkEdge): void => {
    const list = adjacency.get(parentKey);
    if (list) {
      list.push(edge);
    } else {
      adjacency.set(parentKey, [edge]);
    }
  };

  for (const tbl of catalogTables) {
    const childRef = `${tbl.schema_name}.${tbl.table_name}`;
    const childTable = activeTables.get(childRef);
    if (!childTable) continue;
    for (const fk of tbl.foreign_keys ?? []) {
      const parentRef = `${fk.referenced_schema}.${fk.referenced_table}`;
      if (!activeTables.has(parentRef)) continue;
      if (cycleBreakEdges.has(fkColumnKey(childRef, fk.constraint_name))) continue;
      if (fk.columns.length !== fk.referenced_columns.length) continue;
      for (let i = 0; i < fk.columns.length; i += 1) {
        const childColumn = fk.columns[i];
        const parentColumn = fk.referenced_columns[i];
        if (!childColumn || !parentColumn) continue;
        const childRule = childTable.columns.get(childColumn);
        if (!childRule || childRule.action === 'drop') continue;
        addOutgoingEdge(fkColumnKey(parentRef, parentColumn), {
          constraintName: fk.constraint_name,
          isVirtual: false,
          childRef,
          childColumn,
          childKey: fkColumnKey(childRef, childColumn),
        });
      }
    }
  }

  for (const vfk of getEffectiveVirtualForeignKeys(definition)) {
    const childRef = `${vfk.child_schema}.${vfk.child_table}`;
    const parentRef = `${vfk.parent_schema}.${vfk.parent_table}`;
    const childTable = activeTables.get(childRef);
    if (!childTable || !activeTables.has(parentRef)) continue;
    if (cycleBreakEdges.has(fkColumnKey(childRef, vfk.name))) continue;
    if (vfk.child_columns.length !== vfk.parent_columns.length) continue;
    for (let i = 0; i < vfk.child_columns.length; i += 1) {
      const childColumn = vfk.child_columns[i];
      const parentColumn = vfk.parent_columns[i];
      if (!childColumn || !parentColumn) continue;
      const childRule = childTable.columns.get(childColumn);
      if (!childRule || childRule.action === 'drop') continue;
      addOutgoingEdge(fkColumnKey(parentRef, parentColumn), {
        constraintName: vfk.name,
        isVirtual: true,
        childRef,
        childColumn,
        childKey: fkColumnKey(childRef, childColumn),
      });
    }
  }

  if (adjacency.size === 0) {
    return result;
  }

  // Seed direct propagatable rules on active tables in deterministic (schema, table, column) order
  // matching Rust's BTreeMap<(TableId, String), _> seeding order.
  const seedEntries: {
    key: string;
    schemaName: string;
    tableName: string;
    columnName: string;
    source: PropagatedSource;
  }[] = [];

  for (const [tableRef, entry] of activeTables) {
    for (const [colName, col] of entry.columns) {
      const generator = toCanonicalGenerator(col);
      if (!generator) continue;
      seedEntries.push({
        key: fkColumnKey(tableRef, colName),
        schemaName: entry.schemaName,
        tableName: entry.tableName,
        columnName: colName,
        source: {
          sourceSchema: entry.schemaName,
          sourceTable: entry.tableName,
          sourceColumn: colName,
          action: generator.action,
          keyName: generator.keyName,
          transformParams: col.transform_params ?? null,
          generator,
        },
      });
    }
  }

  seedEntries.sort(
    (a, b) =>
      compareStringsUtf8(a.schemaName, b.schemaName) ||
      compareStringsUtf8(a.tableName, b.tableName) ||
      compareStringsUtf8(a.columnName, b.columnName),
  );

  const effectiveSource = new Map<string, PropagatedSource>();
  const resolvedGen = new Map<string, CanonicalGenerator>();
  const queue: string[] = [];
  const inQueue = new Set<string>();
  let queueHead = 0;

  const enqueue = (key: string): void => {
    if (!inQueue.has(key)) {
      inQueue.add(key);
      queue.push(key);
    }
  };

  for (const seed of seedEntries) {
    effectiveSource.set(seed.key, seed.source);
    enqueue(seed.key);
  }

  while (queueHead < queue.length) {
    const parentKey = queue[queueHead];
    queueHead += 1;
    if (parentKey === undefined) continue;
    inQueue.delete(parentKey);

    const parentSrc = effectiveSource.get(parentKey);
    if (!parentSrc) continue;
    const outgoing = adjacency.get(parentKey);
    if (!outgoing) continue;

    for (const edge of outgoing) {
      const childTable = activeTables.get(edge.childRef);
      const childRule = childTable?.columns.get(edge.childColumn);
      if (!childRule || childRule.action === 'drop') continue;

      const { childKey } = edge;

      if (childRule.fk_override) {
        if (!result.has(childKey)) {
          const sourceTableRef = `${parentSrc.sourceSchema}.${parentSrc.sourceTable}`;
          result.set(childKey, {
            source_schema: parentSrc.sourceSchema,
            source_table: parentSrc.sourceTable,
            source_table_ref: sourceTableRef,
            source_column: parentSrc.sourceColumn,
            constraint_name: edge.constraintName,
            is_virtual: edge.isVirtual,
            inherited_action: parentSrc.action,
            inherited_key_name: parentSrc.keyName,
            inherited_transform_params: parentSrc.transformParams,
            status: 'overridden',
          });
        }
        continue;
      }

      const prevGen = resolvedGen.get(childKey);
      if (prevGen) {
        const existing = result.get(childKey);
        if (
          existing &&
          !canonicalGeneratorsEqual(prevGen, parentSrc.generator) &&
          existing.status !== 'conflict'
        ) {
          result.set(childKey, {
            ...existing,
            status: 'conflict',
            conflict_reason: `Conflicting generators inherited from ${existing.source_table_ref}.${existing.source_column} and ${parentSrc.sourceSchema}.${parentSrc.sourceTable}.${parentSrc.sourceColumn}`,
          });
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

      resolvedGen.set(childKey, parentSrc.generator);

      if (childRule.action === 'keep' || rulesMatch(childRule, parentSrc.generator)) {
        result.set(childKey, { ...baseDto, status: 'inherited' });
        const prevSource = effectiveSource.get(childKey);
        if (!samePropagatedSource(prevSource, parentSrc)) {
          effectiveSource.set(childKey, parentSrc);
          enqueue(childKey);
        }
        continue;
      }

      result.set(childKey, {
        ...baseDto,
        status: 'conflict',
        conflict_reason: `Explicit action \`${childRule.action}\` conflicts with inherited \`${parentSrc.action}\` from ${sourceTableRef}.${parentSrc.sourceColumn}. Set an explicit override or revert to inherited.`,
      });
    }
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
