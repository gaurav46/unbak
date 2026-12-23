import type {
  PolicyColumnRule,
  PolicyDefinition,
  PolicyRowRule,
  PolicySubsettingConfig,
  PolicyTableRule,
} from '../api/types';
import { formatClassificationLabel, formatColumnAction } from './presentation';
import { formatRowOverrideSummary, formatTransformParamsForDiff } from './transformParams';

export type ChangeType = 'added' | 'removed' | 'changed';

export interface PolicyDiffEntry {
  changeType: ChangeType;
  table: string;
  /** What changed within the table: `table`, `table mode`, `subsetting`, `column <name>`, `row rule` or `entity binding`. */
  target: string;
  before: string | null;
  after: string | null;
}

const key = (t: PolicyTableRule) => `${t.schema_name}.${t.table_name}`;

function describeSubsetting(s: PolicySubsettingConfig | null | undefined): string | null {
  if (!s) return null;
  const parts = [
    `${s.target_schema}.${s.target_table} @ ${s.sample_percent}%`,
    `seed=${s.seed_ref}`,
    `lookup=${s.lookup_mode ?? 'full'}`,
  ];
  if (s.root_predicate) parts.push(`where ${s.root_predicate}`);
  if ((s.cycle_break_edges ?? []).length > 0) {
    parts.push(`breaks=${(s.cycle_break_edges ?? []).length}`);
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
  if (c.entity_type) parts.push(`entity=${c.entity_type}`);
  if (c.key_name) parts.push(`key=${c.key_name}`);
  parts.push(...formatTransformParamsForDiff(c.transform_params));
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

  for (const [name, t] of afterTables) {
    const prev = beforeTables.get(name);
    if (!prev) {
      entries.push({
        changeType: 'added',
        table: name,
        target: 'table',
        before: null,
        after: `${t.columns.length} columns`,
      });
    } else {
      const prevMode = prev.mode ?? 'de_identify';
      const nextMode = t.mode ?? 'de_identify';
      if (prevMode !== nextMode) {
        entries.push({
          changeType: 'changed',
          table: name,
          target: 'table mode',
          before: prevMode,
          after: nextMode,
        });
      }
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
    if (prev && prevBinding !== nextBinding) {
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
