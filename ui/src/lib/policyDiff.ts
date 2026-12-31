import type {
  CsvIndexRuleParam,
  PathRuleParam,
  PolicyColumnRule,
  PolicyDefinition,
  PolicyIncrementalConfig,
  PolicyRowRule,
  PolicySubsettingConfig,
  PolicyTableRule,
  PolicyVirtualForeignKey,
  TransformParams,
} from '../api/types';
import {
  formatClassificationLabel,
  formatColumnAction,
  formatIncrementalWriteStrategy,
  formatLookupTableMode,
  formatOutOfSubsetTableMode,
  formatTableMode,
} from './presentation';
import {
  formatCsvRuleActionForDiff,
  formatPathRuleActionForDiff,
  formatRowOverrideSummary,
  formatTransformParamsForDiff,
} from './transformParams';

export type ChangeType = 'added' | 'removed' | 'changed';

export interface PolicyDiffEntry {
  changeType: ChangeType;
  table: string;
  /** What changed within the table: `table`, `table mode`, `subsetting`, `column <name>`, `column <name> · path <path>`, `column <name> · index <N>`, `column <name> · index order`, `column <name> · default rule`, `row rule` or `entity binding`. */
  target: string;
  before: string | null;
  after: string | null;
}

export interface PathRuleDiffEntry {
  changeType: ChangeType;
  path: string;
  before: string | null;
  after: string | null;
}

interface CsvIndexRuleDiffEntry {
  changeType: ChangeType;
  index: string;
  before: string | null;
  after: string | null;
}

const key = (t: PolicyTableRule) => `${t.schema_name}.${t.table_name}`;

function isSemiStructuredAction(action: PolicyColumnRule['action']): boolean {
  return action === 'json_mask' || action === 'xml_mask' || action === 'html_mask';
}

function indexPathRules(
  rules: readonly PathRuleParam[],
): Array<{ lookupKey: string; displayPath: string; rule: PathRuleParam }> {
  const counts = new Map<string, number>();
  return rules.map((rule) => {
    const seen = (counts.get(rule.path) ?? 0) + 1;
    counts.set(rule.path, seen);
    const displayPath = seen === 1 ? rule.path : `${rule.path} (#${seen})`;
    return { lookupKey: displayPath, displayPath, rule };
  });
}

/**
 * Compute structured per-path diffs between two ordered `path_rules` lists.
 */
export function diffPathRules(
  beforeRules: readonly PathRuleParam[],
  afterRules: readonly PathRuleParam[],
): PathRuleDiffEntry[] {
  const prevIndexed = indexPathRules(beforeRules);
  const nextIndexed = indexPathRules(afterRules);
  const prevMap = new Map(prevIndexed.map((item) => [item.lookupKey, item]));
  const nextMap = new Map(nextIndexed.map((item) => [item.lookupKey, item]));
  const entries: PathRuleDiffEntry[] = [];

  for (const item of prevIndexed) {
    if (!nextMap.has(item.lookupKey)) {
      entries.push({
        changeType: 'removed',
        path: item.displayPath,
        before: formatPathRuleActionForDiff(item.rule),
        after: null,
      });
    }
  }

  for (const item of nextIndexed) {
    const prev = prevMap.get(item.lookupKey);
    const afterDesc = formatPathRuleActionForDiff(item.rule);
    if (!prev) {
      entries.push({
        changeType: 'added',
        path: item.displayPath,
        before: null,
        after: afterDesc,
      });
    } else {
      const beforeDesc = formatPathRuleActionForDiff(prev.rule);
      if (beforeDesc !== afterDesc) {
        entries.push({
          changeType: 'changed',
          path: item.displayPath,
          before: beforeDesc,
          after: afterDesc,
        });
      }
    }
  }

  return entries;
}

function stripPathRules(params: TransformParams | null | undefined): TransformParams | null {
  if (!params) return null;
  const rest: TransformParams = { ...params };
  delete rest.path_rules;
  return Object.keys(rest).length > 0 ? rest : null;
}

function describeColumnWithoutPathRules(c: PolicyColumnRule): string {
  const parts = [formatColumnAction(c.action), formatClassificationLabel(c.classification)];
  const outputName = c.output_name?.trim();
  if (outputName && outputName !== c.column) parts.push(`output_name=${outputName}`);
  if (c.entity_type) parts.push(`entity=${c.entity_type}`);
  if (c.key_name) parts.push(`key=${c.key_name}`);
  if (c.fk_override) parts.push('fk_override=true');
  if (c.locked_for_children) parts.push('locked_for_children=true');
  parts.push(...formatTransformParamsForDiff(stripPathRules(c.transform_params)));
  const comment = c.comment?.trim();
  if (comment) parts.push(`comment=${JSON.stringify(comment)}`);
  return parts.join(' · ');
}

function indexCsvRules(
  rules: readonly CsvIndexRuleParam[],
): Array<{ lookupKey: string; displayIndex: string; rule: CsvIndexRuleParam }> {
  const counts = new Map<number, number>();
  return rules.map((rule) => {
    const seen = (counts.get(rule.index) ?? 0) + 1;
    counts.set(rule.index, seen);
    const displayIndex = seen === 1 ? String(rule.index) : `${rule.index} (#${seen})`;
    return { lookupKey: displayIndex, displayIndex, rule };
  });
}

function diffCsvIndexRules(
  beforeRules: readonly CsvIndexRuleParam[],
  afterRules: readonly CsvIndexRuleParam[],
): CsvIndexRuleDiffEntry[] {
  const prevIndexed = indexCsvRules(beforeRules);
  const nextIndexed = indexCsvRules(afterRules);
  const prevMap = new Map(prevIndexed.map((item) => [item.lookupKey, item]));
  const nextMap = new Map(nextIndexed.map((item) => [item.lookupKey, item]));
  const entries: CsvIndexRuleDiffEntry[] = [];

  for (const item of prevIndexed) {
    if (!nextMap.has(item.lookupKey)) {
      entries.push({
        changeType: 'removed',
        index: item.displayIndex,
        before: formatCsvRuleActionForDiff(item.rule),
        after: null,
      });
    }
  }

  for (const item of nextIndexed) {
    const prev = prevMap.get(item.lookupKey);
    const afterDesc = formatCsvRuleActionForDiff(item.rule);
    if (!prev) {
      entries.push({
        changeType: 'added',
        index: item.displayIndex,
        before: null,
        after: afterDesc,
      });
    } else {
      const beforeDesc = formatCsvRuleActionForDiff(prev.rule);
      if (beforeDesc !== afterDesc) {
        entries.push({
          changeType: 'changed',
          index: item.displayIndex,
          before: beforeDesc,
          after: afterDesc,
        });
      }
    }
  }

  return entries;
}

function stripCsvRules(params: TransformParams | null | undefined): TransformParams | null {
  if (!params) return null;
  const rest: TransformParams = { ...params };
  delete rest.index_rules;
  delete rest.default_rule;
  return Object.keys(rest).length > 0 ? rest : null;
}

function describeColumnWithoutCsvRules(c: PolicyColumnRule): string {
  const parts = [formatColumnAction(c.action), formatClassificationLabel(c.classification)];
  const outputName = c.output_name?.trim();
  if (outputName && outputName !== c.column) parts.push(`output_name=${outputName}`);
  if (c.entity_type) parts.push(`entity=${c.entity_type}`);
  if (c.key_name) parts.push(`key=${c.key_name}`);
  if (c.fk_override) parts.push('fk_override=true');
  if (c.locked_for_children) parts.push('locked_for_children=true');
  parts.push(...formatTransformParamsForDiff(stripCsvRules(c.transform_params)));
  const comment = c.comment?.trim();
  if (comment) parts.push(`comment=${JSON.stringify(comment)}`);
  return parts.join(' · ');
}

function describeVirtualForeignKeys(
  vfks: readonly PolicyVirtualForeignKey[] | null | undefined,
): string | null {
  if (!vfks || vfks.length === 0) return null;
  return vfks
    .map(
      (v) =>
        `${v.name}:${v.child_schema}.${v.child_table}(${v.child_columns.join(',')})->${v.parent_schema}.${v.parent_table}(${v.parent_columns.join(',')})`,
    )
    .sort()
    .join('; ');
}

function describeSubsetting(s: PolicySubsettingConfig | null | undefined): string | null {
  if (!s) return null;
  const targetDescriptions = (s.targets ?? []).map((t) => {
    const base = `${t.target_schema}.${t.target_table} @ ${t.sample_percent}%`;
    return t.root_predicate ? `${base} where ${t.root_predicate}` : base;
  });
  const parts = [
    targetDescriptions.join(', '),
    `Seed: ${s.seed_ref}`,
    `Upstream lookup: ${formatLookupTableMode(s.lookup_mode)}`,
    `Out-of-subset: ${formatOutOfSubsetTableMode(s.out_of_subset_mode)}`,
  ];
  const cycleBreakEdges = (s.cycle_break_edges ?? [])
    .map((edge) => `${edge.from_schema}.${edge.from_table}:${edge.constraint_name}`)
    .sort();
  if (cycleBreakEdges.length > 0) {
    parts.push(`Cycle-break edges: ${cycleBreakEdges.join(', ')}`);
  }
  const vfks = s.virtual_foreign_keys ?? [];
  if (vfks.length > 0) {
    const summary = vfks
      .map(
        (v) =>
          `${v.name}:${v.child_schema}.${v.child_table}(${v.child_columns.join(',')})->${v.parent_schema}.${v.parent_table}(${v.parent_columns.join(',')})`,
      )
      .sort()
      .join('; ');
    parts.push(`virtual_fks=[${summary}]`);
  }
  return parts.join(' · ');
}

function describeColumn(c: PolicyColumnRule): string {
  const parts = [formatColumnAction(c.action), formatClassificationLabel(c.classification)];
  const outputName = c.output_name?.trim();
  if (outputName && outputName !== c.column) parts.push(`output_name=${outputName}`);
  if (c.entity_type) parts.push(`entity=${c.entity_type}`);
  if (c.key_name) parts.push(`key=${c.key_name}`);
  if (c.fk_override) parts.push('fk_override=true');
  if (c.locked_for_children) parts.push('locked_for_children=true');
  parts.push(...formatTransformParamsForDiff(c.transform_params));
  const comment = c.comment?.trim();
  if (comment) parts.push(`comment=${JSON.stringify(comment)}`);
  return parts.join(' · ');
}

export function describeRowRule(r: PolicyRowRule): string {
  if (r.exclude_when) return `exclude when ${r.exclude_when}`;
  const overrides = Object.entries(r.column_overrides ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([c, ov]) => `${c} → ${formatRowOverrideSummary(ov)}`)
    .join(', ');
  return `when ${r.when ?? '?'}: ${overrides || '(no column overrides)'}`;
}

export function describeEntityBinding(t: PolicyTableRule): string | null {
  return t.entity_type || t.entity_key_column
    ? `${t.entity_type ?? '?'} via ${t.entity_key_column ?? '?'}`
    : null;
}

export function describeIncrementalConfig(
  cfg: PolicyIncrementalConfig | null | undefined,
): string | null {
  if (!cfg) return null;
  if (cfg.replication_method === 'wal_cdc') {
    const parts = [
      'method=wal_cdc',
      `deletes=${cfg.delete_mode ?? 'tombstone'}`,
      `strategy=${formatIncrementalWriteStrategy(cfg.write_strategy)}`,
    ];
    return parts.join(' · ');
  }
  const parts = [
    `watermark=${cfg.watermark_column ?? ''}`,
    `strategy=${formatIncrementalWriteStrategy(cfg.write_strategy)}`,
  ];
  if (
    cfg.lookback_seconds !== undefined &&
    cfg.lookback_seconds !== null &&
    cfg.lookback_seconds > 0
  ) {
    parts.push(`lookback=${cfg.lookback_seconds}s`);
  }
  return parts.join(' · ');
}

/** Diff two policy definitions; `before` is undefined for a policy's first version. */
export function diffPolicyDefinitions(
  before: PolicyDefinition | undefined,
  after: PolicyDefinition,
): PolicyDiffEntry[] {
  const entries: PolicyDiffEntry[] = [];
  const beforeTables = new Map((before?.tables ?? []).map((t) => [key(t), t]));
  const afterTables = new Map(after.tables.map((t) => [key(t), t]));

  for (const [name, t] of beforeTables) {
    if (!afterTables.has(name)) {
      entries.push({
        changeType: 'removed',
        table: name,
        target: 'table',
        before: `${t.columns.length} columns`,
        after: null,
      });
    }
  }

  const beforeSub = describeSubsetting(before?.subsetting);
  const afterSub = describeSubsetting(after.subsetting);
  if (beforeSub !== afterSub) {
    entries.push({
      changeType: beforeSub && afterSub ? 'changed' : afterSub ? 'added' : 'removed',
      table: '(policy)',
      target: 'subsetting',
      before: beforeSub,
      after: afterSub,
    });
  }

  const beforePolicyVfks = describeVirtualForeignKeys(before?.virtual_foreign_keys);
  const afterPolicyVfks = describeVirtualForeignKeys(after.virtual_foreign_keys);
  if (beforePolicyVfks !== afterPolicyVfks) {
    entries.push({
      changeType:
        beforePolicyVfks && afterPolicyVfks ? 'changed' : afterPolicyVfks ? 'added' : 'removed',
      table: '(policy)',
      target: 'virtual foreign keys',
      before: beforePolicyVfks,
      after: afterPolicyVfks,
    });
  }

  for (const [name, t] of afterTables) {
    const prev = beforeTables.get(name);
    const nextMode = t.mode ?? 'de_identify';
    if (!prev) {
      entries.push({
        changeType: 'added',
        table: name,
        target: 'table',
        before: null,
        after: `${t.columns.length} columns`,
      });
      if (nextMode !== 'de_identify') {
        entries.push({
          changeType: 'added',
          table: name,
          target: 'table mode',
          before: null,
          after: formatTableMode(nextMode),
        });
      }
    } else {
      const prevMode = prev.mode ?? 'de_identify';
      if (prevMode !== nextMode) {
        entries.push({
          changeType: 'changed',
          table: name,
          target: 'table mode',
          before: formatTableMode(prevMode),
          after: formatTableMode(nextMode),
        });
      }
    }

    const prevIncremental = prev ? describeIncrementalConfig(prev.incremental) : null;
    const nextIncremental = describeIncrementalConfig(t.incremental);
    if (prevIncremental !== nextIncremental) {
      entries.push({
        changeType:
          prevIncremental && nextIncremental ? 'changed' : nextIncremental ? 'added' : 'removed',
        table: name,
        target: 'incremental config',
        before: prevIncremental,
        after: nextIncremental,
      });
    }

    const prevWhereFilter = prev?.where_filter?.trim() || null;
    const nextWhereFilter = t.where_filter?.trim() || null;
    if (prevWhereFilter !== nextWhereFilter) {
      entries.push({
        changeType:
          prevWhereFilter && nextWhereFilter ? 'changed' : nextWhereFilter ? 'added' : 'removed',
        table: name,
        target: 'table filter (WHERE)',
        before: prevWhereFilter,
        after: nextWhereFilter,
      });
    }

    const prevCols = new Map((prev?.columns ?? []).map((c) => [c.column, c]));
    const nextCols = new Map(t.columns.map((c) => [c.column, c]));
    for (const [col, c] of prevCols) {
      if (!nextCols.has(col)) {
        entries.push({
          changeType: 'removed',
          table: name,
          target: `column ${col}`,
          before: describeColumn(c),
          after: null,
        });
      }
    }
    for (const [col, c] of nextCols) {
      const p = prevCols.get(col);
      if (!p) {
        entries.push({
          changeType: 'added',
          table: name,
          target: `column ${col}`,
          before: null,
          after: describeColumn(c),
        });
      } else if (
        isSemiStructuredAction(p.action) &&
        isSemiStructuredAction(c.action) &&
        p.action === c.action
      ) {
        const prevColBase = describeColumnWithoutPathRules(p);
        const nextColBase = describeColumnWithoutPathRules(c);
        if (prevColBase !== nextColBase) {
          entries.push({
            changeType: 'changed',
            table: name,
            target: `column ${col}`,
            before: prevColBase,
            after: nextColBase,
          });
        }
        const prevPathRules = p.transform_params?.path_rules ?? [];
        const nextPathRules = c.transform_params?.path_rules ?? [];
        const pathDiffs = diffPathRules(prevPathRules, nextPathRules);
        if (pathDiffs.length > 0) {
          for (const pd of pathDiffs) {
            entries.push({
              changeType: pd.changeType,
              table: name,
              target: `column ${col} · path ${pd.path}`,
              before: pd.before,
              after: pd.after,
            });
          }
        } else {
          const prevOrder = prevPathRules.map((r) => r.path).join(' → ');
          const nextOrder = nextPathRules.map((r) => r.path).join(' → ');
          if (prevOrder !== nextOrder) {
            entries.push({
              changeType: 'changed',
              table: name,
              target: `column ${col} · path order`,
              before: prevOrder,
              after: nextOrder,
            });
          }
        }
      } else if (p.action === 'csv_mask' && c.action === 'csv_mask') {
        const prevColBase = describeColumnWithoutCsvRules(p);
        const nextColBase = describeColumnWithoutCsvRules(c);
        if (prevColBase !== nextColBase) {
          entries.push({
            changeType: 'changed',
            table: name,
            target: `column ${col}`,
            before: prevColBase,
            after: nextColBase,
          });
        }
        const prevIndexRules = p.transform_params?.index_rules ?? [];
        const nextIndexRules = c.transform_params?.index_rules ?? [];
        const indexDiffs = diffCsvIndexRules(prevIndexRules, nextIndexRules);
        if (indexDiffs.length > 0) {
          for (const id of indexDiffs) {
            entries.push({
              changeType: id.changeType,
              table: name,
              target: `column ${col} · index ${id.index}`,
              before: id.before,
              after: id.after,
            });
          }
        } else {
          const prevOrder = prevIndexRules.map((r) => String(r.index)).join(' → ');
          const nextOrder = nextIndexRules.map((r) => String(r.index)).join(' → ');
          if (prevOrder !== nextOrder) {
            entries.push({
              changeType: 'changed',
              table: name,
              target: `column ${col} · index order`,
              before: prevOrder,
              after: nextOrder,
            });
          }
        }
        const prevDefaultRule = p.transform_params?.default_rule
          ? formatCsvRuleActionForDiff(p.transform_params.default_rule)
          : null;
        const nextDefaultRule = c.transform_params?.default_rule
          ? formatCsvRuleActionForDiff(c.transform_params.default_rule)
          : null;
        if (prevDefaultRule !== nextDefaultRule) {
          entries.push({
            changeType:
              prevDefaultRule && nextDefaultRule
                ? 'changed'
                : nextDefaultRule
                  ? 'added'
                  : 'removed',
            table: name,
            target: `column ${col} · default rule`,
            before: prevDefaultRule,
            after: nextDefaultRule,
          });
        }
      } else if (describeColumn(p) !== describeColumn(c)) {
        entries.push({
          changeType: 'changed',
          table: name,
          target: `column ${col}`,
          before: describeColumn(p),
          after: describeColumn(c),
        });
      }
    }

    const prevBinding = prev ? describeEntityBinding(prev) : null;
    const nextBinding = describeEntityBinding(t);
    if (prevBinding !== nextBinding) {
      entries.push({
        changeType: prevBinding && nextBinding ? 'changed' : nextBinding ? 'added' : 'removed',
        table: name,
        target: 'entity binding',
        before: prevBinding,
        after: nextBinding,
      });
    }

    const prevRows = new Set((prev?.rows ?? []).map(describeRowRule));
    const nextRows = new Set((t.rows ?? []).map(describeRowRule));
    for (const r of prevRows) {
      if (!nextRows.has(r))
        entries.push({
          changeType: 'removed',
          table: name,
          target: 'row rule',
          before: r,
          after: null,
        });
    }
    for (const r of nextRows) {
      if (!prevRows.has(r))
        entries.push({
          changeType: 'added',
          table: name,
          target: 'row rule',
          before: null,
          after: r,
        });
    }
  }

  return entries;
}
