import { formatClassificationLabel } from '../lib/presentation';
import type { CatalogColumnRow } from './catalogColumnDefs';

export type CatalogFacetGroupKey =
  'classification' | 'logicalType' | 'nullability' | 'keyRole' | 'compatibility';

type CatalogNullabilityValue = 'null' | 'not_null';
type CatalogKeyRoleValue = 'primary_key' | 'foreign_key' | 'non_key';
type CatalogCompatibilityValue = 'supported' | 'unsupported';

export interface CatalogColumnFacetFilters {
  readonly classification: readonly string[];
  readonly logicalType: readonly string[];
  readonly nullability: readonly CatalogNullabilityValue[];
  readonly keyRole: readonly CatalogKeyRoleValue[];
  readonly compatibility: readonly CatalogCompatibilityValue[];
}

interface CatalogFacetOption {
  readonly value: string;
  readonly label: string;
  readonly count: number;
  readonly selected: boolean;
}

interface CatalogFacetGroup {
  readonly key: CatalogFacetGroupKey;
  readonly label: string;
  readonly monospace?: boolean;
  readonly options: readonly CatalogFacetOption[];
}

interface ActiveCatalogFacetChip {
  readonly group: CatalogFacetGroupKey;
  readonly groupLabel: string;
  readonly value: string;
  readonly label: string;
}

export const EMPTY_CATALOG_FACET_FILTERS: CatalogColumnFacetFilters = {
  classification: [],
  logicalType: [],
  nullability: [],
  keyRole: [],
  compatibility: [],
};

const FACET_GROUP_LABELS: Record<CatalogFacetGroupKey, string> = {
  classification: 'Classification',
  logicalType: 'Logical Type',
  nullability: 'Nullability',
  keyRole: 'Key Role',
  compatibility: 'Compatibility',
};

const CLASSIFICATION_SORT_ORDER: readonly string[] = [
  'Direct PHI',
  'Quasi-Identifier',
  'Secret',
  'Possible PHI (Free Text)',
  'PII',
  'Confidential',
  'Public',
];

const NULLABILITY_OPTIONS: readonly { value: CatalogNullabilityValue; label: string }[] = [
  { value: 'null', label: 'NULL' },
  { value: 'not_null', label: 'NOT NULL' },
];

const KEY_ROLE_OPTIONS: readonly { value: CatalogKeyRoleValue; label: string }[] = [
  { value: 'primary_key', label: 'Primary key' },
  { value: 'foreign_key', label: 'Foreign key' },
  { value: 'non_key', label: 'Non-key' },
];

const COMPATIBILITY_OPTIONS: readonly { value: CatalogCompatibilityValue; label: string }[] = [
  { value: 'supported', label: 'Supported' },
  { value: 'unsupported', label: 'Unsupported' },
];

const NULLABILITY_LABELS: Record<CatalogNullabilityValue, string> = {
  null: 'NULL',
  not_null: 'NOT NULL',
};

const KEY_ROLE_LABELS: Record<CatalogKeyRoleValue, string> = {
  primary_key: 'Primary key',
  foreign_key: 'Foreign key',
  non_key: 'Non-key',
};

const COMPATIBILITY_LABELS: Record<CatalogCompatibilityValue, string> = {
  supported: 'Supported',
  unsupported: 'Unsupported',
};

function getColumnClassificationValue(col: CatalogColumnRow): string {
  return formatClassificationLabel(col.classification_label);
}

function getColumnNullabilityValue(col: CatalogColumnRow): CatalogNullabilityValue {
  return col.nullable ? 'null' : 'not_null';
}

function getColumnCompatibilityValue(col: CatalogColumnRow): CatalogCompatibilityValue {
  return col.unsupported_reason ? 'unsupported' : 'supported';
}

function buildForeignKeyLookup(columns: readonly CatalogColumnRow[]): Map<string, Set<string>> {
  const lookup = new Map<string, Set<string>>();
  for (const col of columns) {
    const tableId = col.table.id;
    if (lookup.has(tableId)) continue;
    const fkCols = new Set<string>();
    for (const fk of col.table.foreign_keys) {
      for (const fkColName of fk.columns) {
        fkCols.add(fkColName);
      }
    }
    lookup.set(tableId, fkCols);
  }
  return lookup;
}

function columnHasKeyRole(
  col: CatalogColumnRow,
  role: CatalogKeyRoleValue,
  fkLookup: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  const isPrimary = col.is_primary_key;
  const isForeign = fkLookup.get(col.table.id)?.has(col.name) ?? false;
  switch (role) {
    case 'primary_key':
      return isPrimary;
    case 'foreign_key':
      return isForeign;
    case 'non_key':
      return !isPrimary && !isForeign;
    default: {
      const _exhaustive: never = role;
      return _exhaustive;
    }
  }
}

function matchesTextFilter(
  col: CatalogColumnRow,
  normalizedTerm: string,
  allTablesMode: boolean,
): boolean {
  if (!normalizedTerm) return true;
  return [
    allTablesMode ? col.tableRef : null,
    col.name,
    col.logical_type,
    col.native_type,
    col.classification_label,
    getColumnClassificationValue(col),
    col.description,
  ]
    .filter((v): v is string => typeof v === 'string')
    .some((v) => v.toLowerCase().includes(normalizedTerm));
}

function matchesFacetGroup(
  col: CatalogColumnRow,
  group: CatalogFacetGroupKey,
  facets: CatalogColumnFacetFilters,
  fkLookup: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  switch (group) {
    case 'classification':
      return (
        facets.classification.length === 0 ||
        facets.classification.includes(getColumnClassificationValue(col))
      );
    case 'logicalType':
      return facets.logicalType.length === 0 || facets.logicalType.includes(col.logical_type);
    case 'nullability':
      return (
        facets.nullability.length === 0 ||
        facets.nullability.includes(getColumnNullabilityValue(col))
      );
    case 'keyRole':
      return (
        facets.keyRole.length === 0 ||
        facets.keyRole.some((role) => columnHasKeyRole(col, role, fkLookup))
      );
    case 'compatibility':
      return (
        facets.compatibility.length === 0 ||
        facets.compatibility.includes(getColumnCompatibilityValue(col))
      );
    default: {
      const _exhaustive: never = group;
      return _exhaustive;
    }
  }
}

const ALL_FACET_GROUPS: readonly CatalogFacetGroupKey[] = [
  'classification',
  'logicalType',
  'nullability',
  'keyRole',
  'compatibility',
];

function matchesAllFacetsExcept(
  col: CatalogColumnRow,
  facets: CatalogColumnFacetFilters,
  fkLookup: ReadonlyMap<string, ReadonlySet<string>>,
  excludedGroup?: CatalogFacetGroupKey,
): boolean {
  for (const group of ALL_FACET_GROUPS) {
    if (group === excludedGroup) continue;
    if (!matchesFacetGroup(col, group, facets, fkLookup)) {
      return false;
    }
  }
  return true;
}

export function filterCatalogColumns(
  columns: readonly CatalogColumnRow[],
  textFilter: string,
  facets: CatalogColumnFacetFilters,
  allTablesMode: boolean,
): CatalogColumnRow[] {
  const normalizedTerm = textFilter.trim().toLowerCase();
  const fkLookup = buildForeignKeyLookup(columns);
  return columns.filter(
    (col) =>
      matchesTextFilter(col, normalizedTerm, allTablesMode) &&
      matchesAllFacetsExcept(col, facets, fkLookup),
  );
}

function compareClassificationLabels(a: string, b: string): number {
  if (a === b) return 0;
  if (a === 'Unclassified') return 1;
  if (b === 'Unclassified') return -1;
  const idxA = CLASSIFICATION_SORT_ORDER.indexOf(a);
  const idxB = CLASSIFICATION_SORT_ORDER.indexOf(b);
  if (idxA !== -1 && idxB !== -1) return idxA - idxB;
  if (idxA !== -1) return -1;
  if (idxB !== -1) return 1;
  return a.localeCompare(b);
}

export function buildCatalogFacetGroups(
  columns: readonly CatalogColumnRow[],
  textFilter: string,
  facets: CatalogColumnFacetFilters,
  allTablesMode: boolean,
): CatalogFacetGroup[] {
  const normalizedTerm = textFilter.trim().toLowerCase();
  const fkLookup = buildForeignKeyLookup(columns);
  const textMatched = columns.filter((col) =>
    matchesTextFilter(col, normalizedTerm, allTablesMode),
  );

  const classificationUniverse = new Set<string>(facets.classification);
  const logicalTypeUniverse = new Set<string>(facets.logicalType);
  for (const col of columns) {
    classificationUniverse.add(getColumnClassificationValue(col));
    logicalTypeUniverse.add(col.logical_type);
  }

  // Classification counts (evaluated against textFilter + all other facet groups)
  const classificationCounts = new Map<string, number>();
  for (const col of textMatched) {
    if (!matchesAllFacetsExcept(col, facets, fkLookup, 'classification')) continue;
    const label = getColumnClassificationValue(col);
    classificationCounts.set(label, (classificationCounts.get(label) ?? 0) + 1);
  }
  const classificationOptions: CatalogFacetOption[] = Array.from(classificationUniverse)
    .sort(compareClassificationLabels)
    .map((value) => ({
      value,
      label: value,
      count: classificationCounts.get(value) ?? 0,
      selected: facets.classification.includes(value),
    }));

  // Logical type counts
  const logicalTypeCounts = new Map<string, number>();
  for (const col of textMatched) {
    if (!matchesAllFacetsExcept(col, facets, fkLookup, 'logicalType')) continue;
    logicalTypeCounts.set(col.logical_type, (logicalTypeCounts.get(col.logical_type) ?? 0) + 1);
  }
  const logicalTypeOptions: CatalogFacetOption[] = Array.from(logicalTypeUniverse)
    .sort((a, b) => a.localeCompare(b))
    .map((value) => ({
      value,
      label: value,
      count: logicalTypeCounts.get(value) ?? 0,
      selected: facets.logicalType.includes(value),
    }));

  // Nullability counts
  const nullabilityCounts: Record<CatalogNullabilityValue, number> = {
    null: 0,
    not_null: 0,
  };
  for (const col of textMatched) {
    if (!matchesAllFacetsExcept(col, facets, fkLookup, 'nullability')) continue;
    nullabilityCounts[getColumnNullabilityValue(col)] += 1;
  }
  const nullabilityOptions: CatalogFacetOption[] = NULLABILITY_OPTIONS.map((opt) => ({
    value: opt.value,
    label: opt.label,
    count: nullabilityCounts[opt.value],
    selected: facets.nullability.includes(opt.value),
  }));

  // Key role counts
  const keyRoleCounts: Record<CatalogKeyRoleValue, number> = {
    primary_key: 0,
    foreign_key: 0,
    non_key: 0,
  };
  for (const col of textMatched) {
    if (!matchesAllFacetsExcept(col, facets, fkLookup, 'keyRole')) continue;
    const isPrimary = col.is_primary_key;
    const isForeign = fkLookup.get(col.table.id)?.has(col.name) ?? false;
    if (isPrimary) keyRoleCounts.primary_key += 1;
    if (isForeign) keyRoleCounts.foreign_key += 1;
    if (!isPrimary && !isForeign) keyRoleCounts.non_key += 1;
  }
  const keyRoleOptions: CatalogFacetOption[] = KEY_ROLE_OPTIONS.map((opt) => ({
    value: opt.value,
    label: opt.label,
    count: keyRoleCounts[opt.value],
    selected: facets.keyRole.includes(opt.value),
  }));

  // Compatibility counts
  const compatibilityCounts: Record<CatalogCompatibilityValue, number> = {
    supported: 0,
    unsupported: 0,
  };
  for (const col of textMatched) {
    if (!matchesAllFacetsExcept(col, facets, fkLookup, 'compatibility')) continue;
    compatibilityCounts[getColumnCompatibilityValue(col)] += 1;
  }
  const compatibilityOptions: CatalogFacetOption[] = COMPATIBILITY_OPTIONS.map((opt) => ({
    value: opt.value,
    label: opt.label,
    count: compatibilityCounts[opt.value],
    selected: facets.compatibility.includes(opt.value),
  }));

  return [
    {
      key: 'classification',
      label: FACET_GROUP_LABELS.classification,
      options: classificationOptions,
    },
    {
      key: 'logicalType',
      label: FACET_GROUP_LABELS.logicalType,
      monospace: true,
      options: logicalTypeOptions,
    },
    {
      key: 'nullability',
      label: FACET_GROUP_LABELS.nullability,
      monospace: true,
      options: nullabilityOptions,
    },
    {
      key: 'keyRole',
      label: FACET_GROUP_LABELS.keyRole,
      options: keyRoleOptions,
    },
    {
      key: 'compatibility',
      label: FACET_GROUP_LABELS.compatibility,
      options: compatibilityOptions,
    },
  ];
}

function toggleListValue<T extends string>(list: readonly T[], value: T): readonly T[] {
  return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
}

function isNullabilityValue(value: string): value is CatalogNullabilityValue {
  return value === 'null' || value === 'not_null';
}

function isKeyRoleValue(value: string): value is CatalogKeyRoleValue {
  return value === 'primary_key' || value === 'foreign_key' || value === 'non_key';
}

function isCompatibilityValue(value: string): value is CatalogCompatibilityValue {
  return value === 'supported' || value === 'unsupported';
}

export function toggleCatalogFacetValue(
  facets: CatalogColumnFacetFilters,
  group: CatalogFacetGroupKey,
  value: string,
): CatalogColumnFacetFilters {
  switch (group) {
    case 'classification':
      return { ...facets, classification: toggleListValue(facets.classification, value) };
    case 'logicalType':
      return { ...facets, logicalType: toggleListValue(facets.logicalType, value) };
    case 'nullability':
      if (!isNullabilityValue(value)) return facets;
      return { ...facets, nullability: toggleListValue(facets.nullability, value) };
    case 'keyRole':
      if (!isKeyRoleValue(value)) return facets;
      return { ...facets, keyRole: toggleListValue(facets.keyRole, value) };
    case 'compatibility':
      if (!isCompatibilityValue(value)) return facets;
      return { ...facets, compatibility: toggleListValue(facets.compatibility, value) };
    default: {
      const _exhaustive: never = group;
      return _exhaustive;
    }
  }
}

export function removeCatalogFacetValue(
  facets: CatalogColumnFacetFilters,
  group: CatalogFacetGroupKey,
  value: string,
): CatalogColumnFacetFilters {
  switch (group) {
    case 'classification':
      return { ...facets, classification: facets.classification.filter((v) => v !== value) };
    case 'logicalType':
      return { ...facets, logicalType: facets.logicalType.filter((v) => v !== value) };
    case 'nullability':
      return { ...facets, nullability: facets.nullability.filter((v) => v !== value) };
    case 'keyRole':
      return { ...facets, keyRole: facets.keyRole.filter((v) => v !== value) };
    case 'compatibility':
      return { ...facets, compatibility: facets.compatibility.filter((v) => v !== value) };
    default: {
      const _exhaustive: never = group;
      return _exhaustive;
    }
  }
}

export function isUnsupportedOnlyFacet(facets: CatalogColumnFacetFilters): boolean {
  return facets.compatibility.length === 1 && facets.compatibility[0] === 'unsupported';
}

export function setUnsupportedOnlyFacet(
  facets: CatalogColumnFacetFilters,
  checked: boolean,
): CatalogColumnFacetFilters {
  return {
    ...facets,
    compatibility: checked ? ['unsupported'] : [],
  };
}

export function countActiveCatalogFacets(facets: CatalogColumnFacetFilters): number {
  return (
    facets.classification.length +
    facets.logicalType.length +
    facets.nullability.length +
    facets.keyRole.length +
    facets.compatibility.length
  );
}

export function getActiveCatalogFacetChips(
  facets: CatalogColumnFacetFilters,
): ActiveCatalogFacetChip[] {
  const chips: ActiveCatalogFacetChip[] = [];

  for (const value of facets.classification) {
    chips.push({
      group: 'classification',
      groupLabel: FACET_GROUP_LABELS.classification,
      value,
      label: value,
    });
  }
  for (const value of facets.logicalType) {
    chips.push({
      group: 'logicalType',
      groupLabel: FACET_GROUP_LABELS.logicalType,
      value,
      label: value,
    });
  }
  for (const value of facets.nullability) {
    chips.push({
      group: 'nullability',
      groupLabel: FACET_GROUP_LABELS.nullability,
      value,
      label: NULLABILITY_LABELS[value],
    });
  }
  for (const value of facets.keyRole) {
    chips.push({
      group: 'keyRole',
      groupLabel: FACET_GROUP_LABELS.keyRole,
      value,
      label: KEY_ROLE_LABELS[value],
    });
  }
  for (const value of facets.compatibility) {
    chips.push({
      group: 'compatibility',
      groupLabel: FACET_GROUP_LABELS.compatibility,
      value,
      label: COMPATIBILITY_LABELS[value],
    });
  }

  return chips;
}

export function serializeCatalogFacetFilters(facets: CatalogColumnFacetFilters): string {
  return [
    facets.classification.join(','),
    facets.logicalType.join(','),
    facets.nullability.join(','),
    facets.keyRole.join(','),
    facets.compatibility.join(','),
  ].join('|');
}
