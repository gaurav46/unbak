import type {
  CatalogTable,
  LookupTableMode,
  OutOfSubsetTableMode,
  PolicyCycleBreakEdge,
  PolicySubsettingConfig,
  PolicyTableRule,
  PolicyVirtualForeignKey,
  TableMode,
} from '../api/types';
import { getEffectiveVirtualForeignKeys } from './fkInheritance';

export type SubsetPreviewRole =
  | 'root'
  | 'downstream'
  | 'upstream_lookup'
  | 'full'
  | 'truncate'
  | 'preserve_destination'
  | 'incremental';

export type SubsetEdgeOrigin = 'physical' | 'virtual';

export interface SubsetPreviewEdge {
  fromTable: string;
  toTable: string;
  constraintName: string;
  columns: string[];
  referencedColumns: string[];
  direction: 'parent_to_child' | 'child_to_lookup';
  origin: SubsetEdgeOrigin;
}

export interface SubsetPreviewStep {
  table: string;
  mode: TableMode;
  role: SubsetPreviewRole;
  waveIndex: number;
  incomingEdges: SubsetPreviewEdge[];
  /** Configured sample percentage when `role === 'root'`. */
  samplePercent?: number;
  /** True when a root target also receives parent FK edges (union semantics). */
  isUnionTarget?: boolean;
  /** Parent tables feeding this root target via FK union edges. */
  unionParentTables?: string[];
}

export interface SubsetPreviewWave {
  index: number;
  steps: SubsetPreviewStep[];
}

export interface SubsetCycleEdgeCandidate {
  fromSchema: string;
  fromTable: string;
  toTable: string;
  constraintName: string;
  origin: SubsetEdgeOrigin;
}

export interface SubsetOrphanedVirtualFk {
  name: string;
  childTable: string;
  parentTable: string;
  missingChild: boolean;
  missingParent: boolean;
}

export interface SubsetGraphPreview {
  valid: boolean;
  error: string | null;
  cycle: string[] | null;
  cycleEdgeCandidates: SubsetCycleEdgeCandidate[];
  orphanedVirtualFks: SubsetOrphanedVirtualFk[];
  waves: SubsetPreviewWave[];
  /** Number of active `de_identify` tables outside targets, downstream dependents, and upstream lookups. */
  outOfSubsetCount?: number;
}

function tableKey(schema: string, table: string): string {
  return `${schema}.${table}`;
}

interface ActiveFk {
  child: string;
  childSchema: string;
  childName: string;
  parent: string;
  constraintName: string;
  columns: string[];
  referencedColumns: string[];
  origin: SubsetEdgeOrigin;
}

export type SubsetTableSummary = Pick<PolicyTableRule, 'schema_name' | 'table_name' | 'mode'>;

/**
 * Encode the subsetting-relevant projection (`schema_name`, `table_name`, normalized `mode`)
 * of policy table rules into a deterministic, collision-free string key.
 *
 * Mirrors the field-projection pattern in `privacySummary.ts` so callers can preserve a
 * stable projected array reference whenever table order, names, and modes are unchanged.
 */
export function encodeSubsettingTablesKey(tables: readonly SubsetTableSummary[]): string {
  let out = '';
  for (const t of tables) {
    const mode: TableMode = t.mode ?? 'de_identify';
    out += `${t.schema_name.length}:${t.schema_name}|${t.table_name.length}:${t.table_name}|${mode};`;
  }
  return out;
}

/**
 * Decode a key produced by {@link encodeSubsettingTablesKey} back into narrow
 * {@link SubsetTableSummary} objects.
 */
export function decodeSubsettingTablesKey(key: string): SubsetTableSummary[] {
  if (key.length === 0) return [];
  const result: SubsetTableSummary[] = [];
  let pos = 0;
  while (pos < key.length) {
    const schemaColon = key.indexOf(':', pos);
    const schemaLen = Number.parseInt(key.slice(pos, schemaColon), 10);
    const schemaStart = schemaColon + 1;
    const schema_name = key.slice(schemaStart, schemaStart + schemaLen);

    const tableLenStart = schemaStart + schemaLen + 1; // skip '|'
    const tableColon = key.indexOf(':', tableLenStart);
    const tableLen = Number.parseInt(key.slice(tableLenStart, tableColon), 10);
    const tableStart = tableColon + 1;
    const table_name = key.slice(tableStart, tableStart + tableLen);

    const modeStart = tableStart + tableLen + 1; // skip '|'
    const entryEnd = key.indexOf(';', modeStart);
    const rawMode = key.slice(modeStart, entryEnd);
    const mode: TableMode =
      rawMode === 'truncate'
        ? 'truncate'
        : rawMode === 'preserve_destination'
          ? 'preserve_destination'
          : rawMode === 'incremental'
            ? 'incremental'
            : rawMode === 'full_refresh_append'
              ? 'full_refresh_append'
              : 'de_identify';

    result.push({ schema_name, table_name, mode });
    pos = entryEnd + 1;
  }
  return result;
}

/**
 * Compute a read-only FK cascade execution preview and detect unresolved cycles for a policy
 * definition against the discovered catalog tables. Mirrors `unbak-policy::subset`.
 */
export function buildSubsetGraphPreview(
  tables: readonly SubsetTableSummary[],
  catalogTables: readonly CatalogTable[],
  subsetting: PolicySubsettingConfig | null | undefined,
  policyVirtualForeignKeys?: readonly PolicyVirtualForeignKey[] | null,
): SubsetGraphPreview {
  if (!subsetting) {
    return {
      valid: true,
      error: null,
      cycle: null,
      cycleEdgeCandidates: [],
      orphanedVirtualFks: [],
      waves: [],
      outOfSubsetCount: 0,
    };
  }

  const policyMap = new Map<string, SubsetTableSummary>();
  for (const t of tables) {
    policyMap.set(tableKey(t.schema_name, t.table_name), t);
  }

  const virtualFks = getEffectiveVirtualForeignKeys({
    virtual_foreign_keys: policyVirtualForeignKeys,
    subsetting,
  });
  const orphanedVirtualFks: SubsetOrphanedVirtualFk[] = [];
  for (const vfk of virtualFks) {
    const childKey = tableKey(vfk.child_schema, vfk.child_table);
    const parentKey = tableKey(vfk.parent_schema, vfk.parent_table);
    const missingChild = !policyMap.has(childKey);
    const missingParent = !policyMap.has(parentKey);
    if (missingChild || missingParent) {
      orphanedVirtualFks.push({
        name: vfk.name,
        childTable: childKey,
        parentTable: parentKey,
        missingChild,
        missingParent,
      });
    }
  }

  const targets = subsetting.targets ?? [];
  if (targets.length === 0) {
    return {
      valid: false,
      error: 'Subsetting requires at least one target table.',
      cycle: null,
      cycleEdgeCandidates: [],
      orphanedVirtualFks,
      waves: [],
      outOfSubsetCount: 0,
    };
  }

  const targetMap = new Map<string, { samplePercent: number }>();
  const targetKeys: string[] = [];
  for (const target of targets) {
    const targetKey = tableKey(target.target_schema, target.target_table);
    if (targetMap.has(targetKey)) {
      return {
        valid: false,
        error: `Duplicate target table "${targetKey}". Each target table can only be listed once.`,
        cycle: null,
        cycleEdgeCandidates: [],
        orphanedVirtualFks,
        waves: [],
        outOfSubsetCount: 0,
      };
    }
    const targetRule = policyMap.get(targetKey);
    if (!targetRule) {
      return {
        valid: false,
        error: `Target table "${targetKey}" is not included in the policy allow-list.`,
        cycle: null,
        cycleEdgeCandidates: [],
        orphanedVirtualFks,
        waves: [],
        outOfSubsetCount: 0,
      };
    }
    if ((targetRule.mode ?? 'de_identify') === 'truncate') {
      return {
        valid: false,
        error: `Target table "${targetKey}" cannot use Truncate mode.`,
        cycle: null,
        cycleEdgeCandidates: [],
        orphanedVirtualFks,
        waves: [],
        outOfSubsetCount: 0,
      };
    }
    if ((targetRule.mode ?? 'de_identify') === 'preserve_destination') {
      return {
        valid: false,
        error: `Target table "${targetKey}" cannot use Preserve destination mode.`,
        cycle: null,
        cycleEdgeCandidates: [],
        orphanedVirtualFks,
        waves: [],
        outOfSubsetCount: 0,
      };
    }
    if ((targetRule.mode ?? 'de_identify') === 'incremental') {
      return {
        valid: false,
        error: `Target table "${targetKey}" cannot use Incremental mode.`,
        cycle: null,
        cycleEdgeCandidates: [],
        orphanedVirtualFks,
        waves: [],
        outOfSubsetCount: 0,
      };
    }
    targetMap.set(targetKey, { samplePercent: target.sample_percent });
    targetKeys.push(targetKey);
  }
  const targetSet = new Set<string>(targetKeys);

  if (orphanedVirtualFks.length > 0) {
    let error: string;
    if (orphanedVirtualFks.length === 1) {
      const orphan = orphanedVirtualFks[0]!;
      const missingTables = [
        ...(orphan.missingChild ? [orphan.childTable] : []),
        ...(orphan.missingParent ? [orphan.parentTable] : []),
      ];
      error =
        missingTables.length === 1
          ? `Virtual foreign key ${orphan.name} references removed table ${missingTables[0]}.`
          : `Virtual foreign key ${orphan.name} references removed tables ${missingTables.join(' and ')}.`;
    } else {
      const details = orphanedVirtualFks.map((orphan) => {
        const missingTables = [
          ...(orphan.missingChild ? [orphan.childTable] : []),
          ...(orphan.missingParent ? [orphan.parentTable] : []),
        ];
        return `${orphan.name} (${missingTables.join(', ')})`;
      });
      error = `${orphanedVirtualFks.length} virtual foreign keys reference removed tables: ${details.join(', ')}.`;
    }
    return {
      valid: false,
      error,
      cycle: null,
      cycleEdgeCandidates: [],
      orphanedVirtualFks,
      waves: [],
      outOfSubsetCount: 0,
    };
  }

  const catalogMap = new Map<string, CatalogTable>();
  for (const ct of catalogTables) {
    catalogMap.set(tableKey(ct.schema_name, ct.table_name), ct);
  }

  const activeTables = new Set<string>();
  for (const [k, t] of policyMap) {
    const mode = t.mode ?? 'de_identify';
    if (mode !== 'truncate' && mode !== 'preserve_destination' && mode !== 'incremental') {
      activeTables.add(k);
    }
  }

  const breakKeys = new Set<string>(
    (subsetting.cycle_break_edges ?? []).map(
      (e: PolicyCycleBreakEdge) => `${e.from_schema}.${e.from_table}::${e.constraint_name}`,
    ),
  );

  const activeEdges: ActiveFk[] = [];
  const childrenOf = new Map<string, ActiveFk[]>();
  const parentsOf = new Map<string, ActiveFk[]>();

  for (const childKey of [...activeTables].sort()) {
    const meta = catalogMap.get(childKey);
    if (!meta) continue;
    for (const fk of meta.foreign_keys ?? []) {
      const parentKey = tableKey(fk.referenced_schema, fk.referenced_table);
      if (!activeTables.has(parentKey)) continue;
      if (breakKeys.has(`${childKey}::${fk.constraint_name}`)) continue;
      const edge: ActiveFk = {
        child: childKey,
        childSchema: meta.schema_name,
        childName: meta.table_name,
        parent: parentKey,
        constraintName: fk.constraint_name,
        columns: [...fk.columns],
        referencedColumns: [...fk.referenced_columns],
        origin: 'physical',
      };
      activeEdges.push(edge);
      const ch = childrenOf.get(parentKey) ?? [];
      ch.push(edge);
      childrenOf.set(parentKey, ch);
      const pa = parentsOf.get(childKey) ?? [];
      pa.push(edge);
      parentsOf.set(childKey, pa);
    }
  }

  for (const vfk of virtualFks) {
    const childKey = tableKey(vfk.child_schema, vfk.child_table);
    const parentKey = tableKey(vfk.parent_schema, vfk.parent_table);
    if (!activeTables.has(childKey) || !activeTables.has(parentKey)) continue;
    if (vfk.child_columns.length === 0 || vfk.child_columns.length !== vfk.parent_columns.length) {
      continue;
    }
    const edge: ActiveFk = {
      child: childKey,
      childSchema: vfk.child_schema,
      childName: vfk.child_table,
      parent: parentKey,
      constraintName: vfk.name,
      columns: [...vfk.child_columns],
      referencedColumns: [...vfk.parent_columns],
      origin: 'virtual',
    };
    activeEdges.push(edge);
    const ch = childrenOf.get(parentKey) ?? [];
    ch.push(edge);
    childrenOf.set(parentKey, ch);
    const pa = parentsOf.get(childKey) ?? [];
    pa.push(edge);
    parentsOf.set(childKey, pa);
  }

  // Cycle detection via DFS on active FK graph (child -> parent).
  const state = new Map<string, 'visiting' | 'visited'>();
  const stack: string[] = [];
  let detectedCycle: string[] | null = null;

  const dfs = (node: string): boolean => {
    state.set(node, 'visiting');
    stack.push(node);
    const neighbors = [...new Set((parentsOf.get(node) ?? []).map((e) => e.parent))].sort();
    for (const next of neighbors) {
      const s = state.get(next);
      if (s === 'visiting') {
        const pos = stack.indexOf(next);
        detectedCycle = [...stack.slice(pos), next];
        return true;
      }
      if (!s && dfs(next)) {
        return true;
      }
    }
    stack.pop();
    state.set(node, 'visited');
    return false;
  };

  for (const node of [...activeTables].sort()) {
    if (!state.has(node) && dfs(node)) {
      break;
    }
  }

  if (detectedCycle) {
    const cycleSet = new Set(detectedCycle);
    const candidates: SubsetCycleEdgeCandidate[] = activeEdges
      .filter((e) => cycleSet.has(e.child) && cycleSet.has(e.parent))
      .map((e) => ({
        fromSchema: e.childSchema,
        fromTable: e.childName,
        toTable: e.parent,
        constraintName: e.constraintName,
        origin: e.origin,
      }));
    return {
      valid: false,
      error: `Unresolved foreign-key cycle detected (${(detectedCycle as string[]).join(' → ')}). Mark a cycle-breaking edge or set one table to Truncate.`,
      cycle: detectedCycle,
      cycleEdgeCandidates: candidates,
      orphanedVirtualFks: [],
      waves: [],
      outOfSubsetCount: 0,
    };
  }

  // Downstream reachability from all targetKeys (parent -> child).
  const downstream = new Set<string>();
  const visitedReachable = new Set<string>(targetKeys);
  const queue: string[] = [...targetKeys];
  let head = 0;
  while (head < queue.length) {
    const curr = queue[head]!;
    head += 1;
    for (const edge of childrenOf.get(curr) ?? []) {
      if (!targetSet.has(edge.child)) {
        downstream.add(edge.child);
      }
      if (!visitedReachable.has(edge.child)) {
        visitedReachable.add(edge.child);
        queue.push(edge.child);
      }
    }
  }

  const subsetted = new Set<string>([...targetKeys, ...downstream]);
  const lookupMode: LookupTableMode = subsetting.lookup_mode ?? 'full';
  const outOfSubsetMode: OutOfSubsetTableMode = subsetting.out_of_subset_mode ?? 'full';

  // Compute transitive upstream lookup tables for both lookup modes so upstream lookups remain
  // protected even when `out_of_subset_mode` is `truncate`.
  const upstreamLookups = new Set<string>();
  const upQueue: string[] = [...subsetted];
  let upHead = 0;
  while (upHead < upQueue.length) {
    const curr = upQueue[upHead]!;
    upHead += 1;
    for (const edge of parentsOf.get(curr) ?? []) {
      if (!subsetted.has(edge.parent) && !upstreamLookups.has(edge.parent)) {
        upstreamLookups.add(edge.parent);
        upQueue.push(edge.parent);
      }
    }
  }

  let outOfSubsetCount = 0;
  for (const k of activeTables) {
    if (!subsetted.has(k) && !upstreamLookups.has(k)) {
      outOfSubsetCount += 1;
    }
  }

  const execDeps = new Map<string, Set<string>>();
  const incomingEdges = new Map<string, SubsetPreviewEdge[]>();
  for (const k of policyMap.keys()) {
    execDeps.set(k, new Set());
    incomingEdges.set(k, []);
  }

  for (const edge of activeEdges) {
    if (subsetted.has(edge.parent) && subsetted.has(edge.child)) {
      execDeps.get(edge.child)!.add(edge.parent);
      incomingEdges.get(edge.child)!.push({
        fromTable: edge.parent,
        toTable: edge.child,
        constraintName: edge.constraintName,
        columns: edge.columns,
        referencedColumns: edge.referencedColumns,
        direction: 'parent_to_child',
        origin: edge.origin,
      });
    } else if (
      lookupMode === 'referenced_only' &&
      upstreamLookups.has(edge.parent) &&
      (subsetted.has(edge.child) || upstreamLookups.has(edge.child))
    ) {
      execDeps.get(edge.parent)!.add(edge.child);
      incomingEdges.get(edge.parent)!.push({
        fromTable: edge.child,
        toTable: edge.parent,
        constraintName: edge.constraintName,
        columns: edge.columns,
        referencedColumns: edge.referencedColumns,
        direction: 'child_to_lookup',
        origin: edge.origin,
      });
    }
  }

  // Kahn's topological wave scheduling via reverse adjacency and in-degree tracking.
  const dependentsOf = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  let frontier: string[] = [];

  for (const k of policyMap.keys()) {
    dependentsOf.set(k, []);
  }
  for (const [node, deps] of execDeps) {
    inDegree.set(node, deps.size);
    if (deps.size === 0) {
      frontier.push(node);
    } else {
      for (const dep of deps) {
        dependentsOf.get(dep)!.push(node);
      }
    }
  }

  const waves: SubsetPreviewWave[] = [];
  let visitedCount = 0;
  const totalNodes = policyMap.size;

  while (frontier.length > 0) {
    frontier.sort();
    const waveIndex = waves.length;
    const nextFrontier: string[] = [];

    const steps: SubsetPreviewStep[] = frontier.map((k) => {
      visitedCount += 1;
      const rule = policyMap.get(k)!;
      const mode: TableMode = rule.mode ?? 'de_identify';
      let role: SubsetPreviewRole = 'full';
      if (mode === 'truncate') {
        role = 'truncate';
      } else if (mode === 'preserve_destination') {
        role = 'preserve_destination';
      } else if (mode === 'incremental') {
        role = 'incremental';
      } else if (targetSet.has(k)) {
        role = 'root';
      } else if (downstream.has(k)) {
        role = 'downstream';
      } else if (lookupMode === 'referenced_only' && upstreamLookups.has(k)) {
        role = 'upstream_lookup';
      } else if (upstreamLookups.has(k)) {
        role = 'full';
      } else if (outOfSubsetMode === 'truncate') {
        role = 'truncate';
      }
      for (const dependent of dependentsOf.get(k) ?? []) {
        const nextDegree = (inDegree.get(dependent) ?? 0) - 1;
        inDegree.set(dependent, nextDegree);
        if (nextDegree === 0) {
          nextFrontier.push(dependent);
        }
      }
      const stepIncoming = incomingEdges.get(k) ?? [];
      const unionParentTables =
        role === 'root'
          ? [
              ...new Set(
                stepIncoming
                  .filter((e) => e.direction === 'parent_to_child')
                  .map((e) => e.fromTable),
              ),
            ].sort()
          : undefined;
      return {
        table: k,
        mode,
        role,
        waveIndex,
        incomingEdges: stepIncoming,
        ...(role === 'root'
          ? {
              samplePercent: targetMap.get(k)?.samplePercent,
              isUnionTarget: (unionParentTables?.length ?? 0) > 0,
              unionParentTables,
            }
          : {}),
      };
    });

    waves.push({ index: waveIndex, steps });
    frontier = nextFrontier;
  }

  if (visitedCount < totalNodes) {
    const unvisited: string[] = [];
    for (const [k, deg] of inDegree) {
      if (deg > 0) {
        unvisited.push(k);
      }
    }
    unvisited.sort();
    return {
      valid: false,
      error: 'Unable to compute topological execution order due to cyclic dependencies.',
      cycle: unvisited,
      cycleEdgeCandidates: [],
      orphanedVirtualFks: [],
      waves: [],
      outOfSubsetCount: 0,
    };
  }

  return {
    valid: true,
    error: null,
    cycle: null,
    cycleEdgeCandidates: [],
    orphanedVirtualFks: [],
    waves,
    outOfSubsetCount,
  };
}
