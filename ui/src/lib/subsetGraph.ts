import type {
  CatalogTable,
  LookupTableMode,
  PolicyCycleBreakEdge,
  PolicySubsettingConfig,
  PolicyTableRule,
  TableMode,
} from '../api/types';

export type SubsetPreviewRole = 'root' | 'downstream' | 'upstream_lookup' | 'full' | 'truncate';

export interface SubsetPreviewEdge {
  fromTable: string;
  toTable: string;
  constraintName: string;
  columns: string[];
  referencedColumns: string[];
  direction: 'parent_to_child' | 'child_to_lookup';
}

export interface SubsetPreviewStep {
  table: string;
  mode: TableMode;
  role: SubsetPreviewRole;
  waveIndex: number;
  incomingEdges: SubsetPreviewEdge[];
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
}

export interface SubsetGraphPreview {
  valid: boolean;
  error: string | null;
  cycle: string[] | null;
  cycleEdgeCandidates: SubsetCycleEdgeCandidate[];
  waves: SubsetPreviewWave[];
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
}

/**
 * Compute a read-only FK cascade execution preview and detect unresolved cycles for a policy
 * definition against the discovered catalog tables. Mirrors `unbak-policy::subset`.
 */
export function buildSubsetGraphPreview(
  tables: readonly PolicyTableRule[],
  catalogTables: readonly CatalogTable[],
  subsetting: PolicySubsettingConfig | null | undefined,
): SubsetGraphPreview {
  if (!subsetting) {
    return {
      valid: true,
      error: null,
      cycle: null,
      cycleEdgeCandidates: [],
      waves: [],
    };
  }

  const policyMap = new Map<string, PolicyTableRule>();
  for (const t of tables) {
    policyMap.set(tableKey(t.schema_name, t.table_name), t);
  }

  const targetKey = tableKey(subsetting.target_schema, subsetting.target_table);
  const targetRule = policyMap.get(targetKey);
  if (!targetRule) {
    return {
      valid: false,
      error: `Target table "${targetKey}" is not included in the policy allow-list.`,
      cycle: null,
      cycleEdgeCandidates: [],
      waves: [],
    };
  }
  if ((targetRule.mode ?? 'de_identify') === 'truncate') {
    return {
      valid: false,
      error: `Target table "${targetKey}" cannot use Truncate mode.`,
      cycle: null,
      cycleEdgeCandidates: [],
      waves: [],
    };
  }

  const catalogMap = new Map<string, CatalogTable>();
  for (const ct of catalogTables) {
    catalogMap.set(tableKey(ct.schema_name, ct.table_name), ct);
  }

  const activeTables = new Set<string>();
  for (const [k, t] of policyMap) {
    if ((t.mode ?? 'de_identify') !== 'truncate') {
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
      }));
    return {
      valid: false,
      error: `Unresolved foreign-key cycle detected (${(detectedCycle as string[]).join(' → ')}). Mark a cycle-breaking edge or set one table to Truncate.`,
      cycle: detectedCycle,
      cycleEdgeCandidates: candidates,
      waves: [],
    };
  }

  // Downstream reachability from targetKey (parent -> child).
  const downstream = new Set<string>();
  const queue: string[] = [targetKey];
  while (queue.length > 0) {
    const curr = queue.shift()!;
    for (const edge of childrenOf.get(curr) ?? []) {
      if (edge.child !== targetKey && !downstream.has(edge.child)) {
        downstream.add(edge.child);
        queue.push(edge.child);
      }
    }
  }

  const subsetted = new Set<string>([targetKey, ...downstream]);
  const lookupMode: LookupTableMode = subsetting.lookup_mode ?? 'full';

  const upstreamLookups = new Set<string>();
  if (lookupMode === 'referenced_only') {
    const upQueue: string[] = [...subsetted];
    while (upQueue.length > 0) {
      const curr = upQueue.shift()!;
      for (const edge of parentsOf.get(curr) ?? []) {
        if (!subsetted.has(edge.parent) && !upstreamLookups.has(edge.parent)) {
          upstreamLookups.add(edge.parent);
          upQueue.push(edge.parent);
        }
      }
    }
  }

  const execDeps = new Map<string, Set<string>>();
  const incomingEdges = new Map<string, SubsetPreviewEdge[]>();
  for (const k of policyMap.keys()) {
    execDeps.set(k, new Set());
    incomingEdges.set(k, []);
  }

  for (const edge of activeEdges) {
    if (subsetted.has(edge.parent) && downstream.has(edge.child)) {
      execDeps.get(edge.child)!.add(edge.parent);
      incomingEdges.get(edge.child)!.push({
        fromTable: edge.parent,
        toTable: edge.child,
        constraintName: edge.constraintName,
        columns: edge.columns,
        referencedColumns: edge.referencedColumns,
        direction: 'parent_to_child',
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
      });
    }
  }

  // Kahn's topological wave scheduling.
  const remaining = new Map<string, Set<string>>();
  for (const [k, deps] of execDeps) {
    remaining.set(k, new Set(deps));
  }

  const waves: SubsetPreviewWave[] = [];
  while (remaining.size > 0) {
    const ready = [...remaining.entries()]
      .filter(([, deps]) => deps.size === 0)
      .map(([k]) => k)
      .sort();
    if (ready.length === 0) {
      return {
        valid: false,
        error: 'Unable to compute topological execution order due to cyclic dependencies.',
        cycle: [...remaining.keys()].sort(),
        cycleEdgeCandidates: [],
        waves: [],
      };
    }

    const waveIndex = waves.length;
    const steps: SubsetPreviewStep[] = ready.map((k) => {
      remaining.delete(k);
      const rule = policyMap.get(k)!;
      const mode: TableMode = rule.mode ?? 'de_identify';
      let role: SubsetPreviewRole = 'full';
      if (mode === 'truncate') {
        role = 'truncate';
      } else if (k === targetKey) {
        role = 'root';
      } else if (downstream.has(k)) {
        role = 'downstream';
      } else if (upstreamLookups.has(k)) {
        role = 'upstream_lookup';
      }
      return {
        table: k,
        mode,
        role,
        waveIndex,
        incomingEdges: incomingEdges.get(k) ?? [],
      };
    });

    for (const deps of remaining.values()) {
      for (const k of ready) {
        deps.delete(k);
      }
    }

    waves.push({ index: waveIndex, steps });
  }

  return {
    valid: true,
    error: null,
    cycle: null,
    cycleEdgeCandidates: [],
    waves,
  };
}
