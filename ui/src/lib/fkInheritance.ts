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
  definition:
    | {
        readonly virtual_foreign_keys?: readonly PolicyVirtualForeignKey[] | null;
        readonly subsetting?: {
          readonly virtual_foreign_keys?: readonly PolicyVirtualForeignKey[] | null;
        } | null;
      }
    | null
    | undefined,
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
  return (
    resolved === 'de_identify' || resolved === 'full_refresh_append' || resolved === 'incremental'
  );
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function stringArraysEqual(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined,
): boolean {
  const left = a ?? null;
  const right = b ?? null;
  if (left === right) return true;
  if (left === null || right === null || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function customCategoryValuesEqual(
  a: TransformParams['values'],
  b: TransformParams['values'],
): boolean {
  const left = a ?? null;
  const right = b ?? null;
  if (left === right) return true;
  if (left === null || right === null || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const l = left[i];
    const r = right[i];
    if (!l || !r) return l === r;
    if (l.value !== r.value || (l.weight ?? null) !== (r.weight ?? null)) return false;
  }
  return true;
}

function pathRulesEqual(
  a: TransformParams['path_rules'],
  b: TransformParams['path_rules'],
): boolean {
  const left = a ?? null;
  const right = b ?? null;
  if (left === right) return true;
  if (left === null || right === null || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const l = left[i];
    const r = right[i];
    if (!l || !r) return l === r;
    if (
      l.path !== r.path ||
      l.action !== r.action ||
      (l.key_name ?? null) !== (r.key_name ?? null) ||
      !paramsEqual(l.transform_params, r.transform_params)
    ) {
      return false;
    }
  }
  return true;
}

function regexRulesEqual(
  a: TransformParams['regex_rules'],
  b: TransformParams['regex_rules'],
): boolean {
  const left = a ?? null;
  const right = b ?? null;
  if (left === right) return true;
  if (left === null || right === null || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const l = left[i];
    const r = right[i];
    if (!l || !r) return l === r;
    if (l.pattern !== r.pattern || l.groups.length !== r.groups.length) return false;
    for (let j = 0; j < l.groups.length; j += 1) {
      const lg = l.groups[j];
      const rg = r.groups[j];
      if (!lg || !rg) return lg === rg;
      if (
        lg.action !== rg.action ||
        (lg.key_name ?? null) !== (rg.key_name ?? null) ||
        !paramsEqual(lg.transform_params, rg.transform_params)
      ) {
        return false;
      }
    }
  }
  return true;
}

function paramsEqual(
  a: TransformParams | null | undefined,
  b: TransformParams | null | undefined,
): boolean {
  if (a === b) return true;
  return (
    (a?.consistent ?? null) === (b?.consistent ?? null) &&
    (a?.consistent_with ?? null) === (b?.consistent_with ?? null) &&
    (a?.format_preserving ?? null) === (b?.format_preserving ?? null) &&
    (a?.generalize_over_89 ?? null) === (b?.generalize_over_89 ?? null) &&
    (a?.keep_last ?? null) === (b?.keep_last ?? null) &&
    (a?.kind ?? null) === (b?.kind ?? null) &&
    (a?.link_group ?? null) === (b?.link_group ?? null) &&
    (a?.mask_char ?? null) === (b?.mask_char ?? null) &&
    (a?.max ?? null) === (b?.max ?? null) &&
    (a?.max_categories ?? null) === (b?.max_categories ?? null) &&
    (a?.max_days ?? null) === (b?.max_days ?? null) &&
    (a?.max_int ?? null) === (b?.max_int ?? null) &&
    (a?.max_partitions ?? null) === (b?.max_partitions ?? null) &&
    (a?.min ?? null) === (b?.min ?? null) &&
    (a?.min_int ?? null) === (b?.min_int ?? null) &&
    (a?.mode ?? null) === (b?.mode ?? null) &&
    (a?.noise_mode ?? null) === (b?.noise_mode ?? null) &&
    (a?.on_no_match ?? null) === (b?.on_no_match ?? null) &&
    (a?.on_null_reference ?? null) === (b?.on_null_reference ?? null) &&
    (a?.on_parse_error ?? null) === (b?.on_parse_error ?? null) &&
    (a?.preserve_case ?? null) === (b?.preserve_case ?? null) &&
    (a?.preserve_nulls ?? null) === (b?.preserve_nulls ?? null) &&
    (a?.replace_all ?? null) === (b?.replace_all ?? null) &&
    (a?.scale ?? null) === (b?.scale ?? null) &&
    (a?.start ?? null) === (b?.start ?? null) &&
    (a?.step ?? null) === (b?.step ?? null) &&
    (a?.target_type ?? null) === (b?.target_type ?? null) &&
    (a?.template ?? null) === (b?.template ?? null) &&
    (a?.value ?? null) === (b?.value ?? null) &&
    stringArraysEqual(a?.partition_by, b?.partition_by) &&
    customCategoryValuesEqual(a?.values, b?.values) &&
    pathRulesEqual(a?.path_rules, b?.path_rules) &&
    regexRulesEqual(a?.regex_rules, b?.regex_rules)
  );
}

type CanonicalGenerator =
  | {
      readonly action: 'tokenize';
      readonly keyName: string | null;
      readonly formatPreserving: boolean;
    }
  | {
      readonly action: 'integer_key';
      readonly keyName: string | null;
      readonly minInt: number | null;
      readonly maxInt: number | null;
    }
  | {
      readonly action: 'character_scramble';
      readonly keyName: string;
      readonly preserveCase: boolean;
    }
  | {
      readonly action: 'character_substitution';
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
  if (rule.action === 'integer_key') {
    return {
      action: 'integer_key',
      keyName: normalizeOptionalString(rule.key_name),
      minInt: rule.transform_params?.min_int ?? null,
      maxInt: rule.transform_params?.max_int ?? null,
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
  if (rule.action === 'character_substitution') {
    const keyName = normalizeOptionalString(rule.key_name);
    if (!keyName) return null;
    return {
      action: 'character_substitution',
      keyName,
      preserveCase: rule.transform_params?.preserve_case !== false,
    };
  }
  return null;
}

function canonicalGeneratorsEqual(a: CanonicalGenerator, b: CanonicalGenerator): boolean {
  if (a.action === 'tokenize' && b.action === 'tokenize') {
    return a.keyName === b.keyName && a.formatPreserving === b.formatPreserving;
  }
  if (a.action === 'integer_key' && b.action === 'integer_key') {
    return a.keyName === b.keyName && a.minInt === b.minInt && a.maxInt === b.maxInt;
  }
  if (a.action === 'character_scramble' && b.action === 'character_scramble') {
    return a.keyName === b.keyName && a.preserveCase === b.preserveCase;
  }
  if (a.action === 'character_substitution' && b.action === 'character_substitution') {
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

function compareStringsLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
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
      compareStringsLex(a.schemaName, b.schemaName) ||
      compareStringsLex(a.tableName, b.tableName) ||
      compareStringsLex(a.columnName, b.columnName),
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
