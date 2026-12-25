import type {
  CatalogTable,
  ClassificationLabel,
  ColumnAction,
  PolicyColumnRule,
} from '../api/types';
import { POLICY_CLASSIFICATION_LABELS } from './policyJson';

export type AllowStateFilter = 'all' | 'allowed' | 'denied';
export type ClassificationFilterValue = '' | '__unclassified__' | ClassificationLabel;
export type ActionFilterValue = '' | '__denied__' | ColumnAction;

export const UNCLASSIFIED_FILTER = '__unclassified__' as const;
export const DENIED_ACTION_FILTER = '__denied__' as const;

export interface ColumnRowView {
  name: string;
  catalogLabel: string | null;
  rule: PolicyColumnRule | undefined;
  tableKey?: string;
  tableIncluded?: boolean;
  tablePreserved?: boolean;
}

export function asLabel(value: string | null | undefined): ClassificationLabel | null {
  return value && (POLICY_CLASSIFICATION_LABELS as readonly string[]).includes(value)
    ? (value as ClassificationLabel)
    : null;
}

export function buildColumnRows(
  catalogColumns: CatalogTable['columns'] | undefined,
  ruleColumns: readonly PolicyColumnRule[],
): ColumnRowView[] {
  const ruleByName = new Map<string, PolicyColumnRule>();
  for (const c of ruleColumns) ruleByName.set(c.column, c);

  const names = new Map<string, string | null>();
  for (const c of catalogColumns ?? []) names.set(c.name, c.classification_label ?? null);
  for (const c of ruleColumns) if (!names.has(c.column)) names.set(c.column, null);

  return [...names.entries()].map(([name, catalogLabel]) => ({
    name,
    catalogLabel,
    rule: ruleByName.get(name),
  }));
}

export function filterColumnRows<T extends ColumnRowView>(
  candidateRows: readonly T[],
  nameQuery: string,
  clsFilter: ClassificationFilterValue,
  allowFilter: AllowStateFilter,
  actFilter: ActionFilterValue,
  tableQuery = '',
  includedTablesOnly = false,
  atRiskOnly = false,
  isRowAtRisk?: (row: T) => boolean,
  hidePreservedTables = false,
  hasCommentOnly = false,
  similarityMemberKeys?: ReadonlySet<string> | null,
): T[] {
  const term = nameQuery.trim().toLowerCase();
  const tableTerm = tableQuery.trim().toLowerCase();
  return candidateRows.filter((r) => {
    if (similarityMemberKeys) {
      const memberKey = r.tableKey ? `${r.tableKey}.${r.name}` : r.name;
      if (!similarityMemberKeys.has(memberKey)) return false;
    }
    if (atRiskOnly && isRowAtRisk && !isRowAtRisk(r)) return false;
    if (includedTablesOnly && r.tableIncluded === false) return false;
    if (hidePreservedTables && r.tablePreserved === true) return false;
    if (hasCommentOnly && !r.rule?.comment?.trim()) return false;
    if (tableTerm && !(r.tableKey ?? '').toLowerCase().includes(tableTerm)) return false;
    if (term && !r.name.toLowerCase().includes(term)) return false;

    if (allowFilter === 'allowed' && !r.rule) return false;
    if (allowFilter === 'denied' && r.rule) return false;

    if (clsFilter) {
      const effectiveLabel = r.rule ? (r.rule.classification ?? null) : asLabel(r.catalogLabel);
      if (clsFilter === UNCLASSIFIED_FILTER) {
        if (effectiveLabel !== null) return false;
      } else if (effectiveLabel !== clsFilter) {
        return false;
      }
    }

    if (actFilter) {
      if (actFilter === DENIED_ACTION_FILTER) {
        if (r.rule) return false;
      } else if (r.rule?.action !== actFilter) {
        return false;
      }
    }

    return true;
  });
}
