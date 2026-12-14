import type {
  ClassificationLabel,
  ColumnAction,
  PolicyColumnRule,
  PolicyDefinition,
  PolicyExport,
  PolicyRowRule,
  PolicyTableRule,
} from '../api/types';

export const POLICY_COLUMN_ACTIONS: readonly ColumnAction[] = [
  'keep',
  'drop',
  'null',
  'redact',
  'tokenize',
  'fake',
  'date_shift',
  'generalize',
  'cast',
];

export const POLICY_ROW_OVERRIDE_ACTIONS: readonly ColumnAction[] = POLICY_COLUMN_ACTIONS.filter(
  (action) => action !== 'drop',
);

export const POLICY_CLASSIFICATION_LABELS: readonly ClassificationLabel[] = [
  'phi.direct',
  'phi.quasi',
  'pii',
  'secret',
  'confidential',
  'public',
  'free_text_possible_phi',
];

export const MAX_POLICY_IMPORT_BYTES = 1024 * 1024;

const UNSAFE_JSON_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

const COLUMN_ACTION_SET: ReadonlySet<string> = new Set(POLICY_COLUMN_ACTIONS);
const ROW_OVERRIDE_ACTION_SET: ReadonlySet<string> = new Set(POLICY_ROW_OVERRIDE_ACTIONS);
const CLASSIFICATION_LABEL_SET: ReadonlySet<string> = new Set(POLICY_CLASSIFICATION_LABELS);

export type ParsePolicyImportResult =
  | {
      ok: true;
      definition: PolicyDefinition;
    }
  | {
      ok: false;
      error: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isOptionalNullableString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === 'string';
}

function findUnsafeJsonKey(root: unknown): string | null {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i -= 1) {
        stack.push(current[i]);
      }
    } else if (isRecord(current)) {
      const keys = Object.keys(current);
      for (const key of keys) {
        if (UNSAFE_JSON_KEYS.has(key)) {
          return key;
        }
      }
      for (let i = keys.length - 1; i >= 0; i -= 1) {
        stack.push(current[keys[i]!]);
      }
    }
  }
  return null;
}

function describeValue(value: unknown): string {
  if (typeof value === 'string') return value;
  const serialized = JSON.stringify(value);
  return serialized ?? typeof value;
}

function slugifyPolicyName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.length > 0 ? slug : 'policy';
}

/**
 * Build a deterministic, filesystem-safe JSON filename for an exported policy version.
 */
export function policyExportFilename(policyName: string, version: number, isDirty = false): string {
  const slug = slugifyPolicyName(policyName);
  const suffix = isDirty ? '-draft' : '';
  return `${slug}-v${version}${suffix}.json`;
}

/**
 * Serialize a `PolicyExport` bundle as pretty-printed JSON.
 * When `draftOverride` is provided (unsaved local edits exist), it is merged into
 * `version.definition` without mutating the source `PolicyExport` object.
 */
export function formatPolicyExportJson(
  exported: PolicyExport,
  draftOverride?: PolicyDefinition,
): string {
  const payload: PolicyExport = draftOverride
    ? {
        ...exported,
        version: {
          ...exported.version,
          definition: draftOverride,
        },
      }
    : exported;
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function validateColumnRule(
  raw: unknown,
  tableKey: string,
  index: number,
  seenColumns: Set<string>,
): { ok: true; rule: PolicyColumnRule } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return {
      ok: false,
      error: `Invalid column rule at ${tableKey}.columns[${index}]: expected an object.`,
    };
  }

  if (!isNonEmptyString(raw.column)) {
    return {
      ok: false,
      error: `Invalid column name at ${tableKey}.columns[${index}]: must be a non-empty string.`,
    };
  }
  const column = raw.column.trim();
  if (seenColumns.has(column)) {
    return {
      ok: false,
      error: `Duplicate column "${column}" in table ${tableKey}.`,
    };
  }
  seenColumns.add(column);

  if (typeof raw.action !== 'string' || !COLUMN_ACTION_SET.has(raw.action)) {
    return {
      ok: false,
      error: `Invalid column action "${describeValue(raw.action)}" for ${tableKey}.${column}. Expected one of: ${POLICY_COLUMN_ACTIONS.join(', ')}.`,
    };
  }
  const action = raw.action as ColumnAction;

  let classification: ClassificationLabel | null = null;
  if (raw.classification !== undefined && raw.classification !== null) {
    if (
      typeof raw.classification !== 'string' ||
      !CLASSIFICATION_LABEL_SET.has(raw.classification)
    ) {
      return {
        ok: false,
        error: `Invalid classification label "${describeValue(raw.classification)}" for ${tableKey}.${column}. Expected one of: ${POLICY_CLASSIFICATION_LABELS.join(', ')}.`,
      };
    }
    classification = raw.classification as ClassificationLabel;
  }

  if (!isOptionalNullableString(raw.entity_type)) {
    return {
      ok: false,
      error: `Invalid entity_type for ${tableKey}.${column}: expected a string or null.`,
    };
  }

  if (!isOptionalNullableString(raw.key_name)) {
    return {
      ok: false,
      error: `Invalid key_name for ${tableKey}.${column}: expected a string or null.`,
    };
  }

  const rule: PolicyColumnRule = {
    column,
    action,
    classification,
    ...(raw.entity_type !== undefined ? { entity_type: raw.entity_type } : {}),
    ...(raw.key_name !== undefined ? { key_name: raw.key_name } : {}),
  };

  return { ok: true, rule };
}

function validateRowRule(
  raw: unknown,
  tableKey: string,
  index: number,
): { ok: true; rule: PolicyRowRule } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return {
      ok: false,
      error: `Invalid row rule at ${tableKey}.rows[${index}]: expected an object.`,
    };
  }

  if (!isOptionalNullableString(raw.exclude_when)) {
    return {
      ok: false,
      error: `Invalid exclude_when at ${tableKey}.rows[${index}]: expected a string or null.`,
    };
  }

  if (!isOptionalNullableString(raw.when)) {
    return {
      ok: false,
      error: `Invalid when predicate at ${tableKey}.rows[${index}]: expected a string or null.`,
    };
  }

  const columnOverrides: Record<string, ColumnAction> = {};
  if (raw.column_overrides !== undefined && raw.column_overrides !== null) {
    if (!isRecord(raw.column_overrides)) {
      return {
        ok: false,
        error: `Invalid column_overrides at ${tableKey}.rows[${index}]: expected an object mapping column names to actions.`,
      };
    }
    for (const [colName, overrideAction] of Object.entries(raw.column_overrides)) {
      if (!isNonEmptyString(colName)) {
        return {
          ok: false,
          error: `Invalid column_overrides key at ${tableKey}.rows[${index}]: column name must be non-empty.`,
        };
      }
      const trimmedColName = colName.trim();
      if (UNSAFE_JSON_KEYS.has(trimmedColName)) {
        return {
          ok: false,
          error: `Invalid column_overrides key "${trimmedColName}" at ${tableKey}.rows[${index}]: unsafe key is not allowed.`,
        };
      }
      if (typeof overrideAction !== 'string' || !COLUMN_ACTION_SET.has(overrideAction)) {
        return {
          ok: false,
          error: `Invalid row override action "${describeValue(overrideAction)}" for ${tableKey}.${colName}.`,
        };
      }
      if (!ROW_OVERRIDE_ACTION_SET.has(overrideAction)) {
        return {
          ok: false,
          error: `Row override on ${tableKey}.${colName} cannot use "drop"; use "null" instead.`,
        };
      }
      columnOverrides[trimmedColName] = overrideAction as ColumnAction;
    }
  }

  const rule: PolicyRowRule = {
    ...(raw.exclude_when !== undefined ? { exclude_when: raw.exclude_when } : {}),
    ...(raw.when !== undefined ? { when: raw.when } : {}),
    column_overrides: columnOverrides,
  };

  return { ok: true, rule };
}

function validateTableRule(
  raw: unknown,
  index: number,
  seenTables: Set<string>,
): { ok: true; rule: PolicyTableRule } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return {
      ok: false,
      error: `Invalid table entry at tables[${index}]: expected an object.`,
    };
  }

  if (!isNonEmptyString(raw.schema_name) || !isNonEmptyString(raw.table_name)) {
    return {
      ok: false,
      error: `Invalid table at tables[${index}]: schema_name and table_name must be non-empty strings.`,
    };
  }

  const schemaName = raw.schema_name.trim();
  const tableName = raw.table_name.trim();
  const key = `${schemaName}.${tableName}`;
  if (seenTables.has(key)) {
    return {
      ok: false,
      error: `Duplicate table "${key}" in policy definition.`,
    };
  }
  seenTables.add(key);

  if (!isOptionalNullableString(raw.entity_type)) {
    return {
      ok: false,
      error: `Invalid entity_type for table ${key}: expected a string or null.`,
    };
  }

  if (!isOptionalNullableString(raw.entity_key_column)) {
    return {
      ok: false,
      error: `Invalid entity_key_column for table ${key}: expected a string or null.`,
    };
  }

  if (!Array.isArray(raw.columns)) {
    return {
      ok: false,
      error: `Invalid columns for table ${key}: expected an array.`,
    };
  }

  const seenColumns = new Set<string>();
  const columns: PolicyColumnRule[] = [];
  for (let i = 0; i < raw.columns.length; i += 1) {
    const colResult = validateColumnRule(raw.columns[i], key, i, seenColumns);
    if (!colResult.ok) return colResult;
    columns.push(colResult.rule);
  }

  const rows: PolicyRowRule[] = [];
  if (raw.rows !== undefined) {
    if (!Array.isArray(raw.rows)) {
      return {
        ok: false,
        error: `Invalid rows for table ${key}: expected an array.`,
      };
    }
    for (let i = 0; i < raw.rows.length; i += 1) {
      const rowResult = validateRowRule(raw.rows[i], key, i);
      if (!rowResult.ok) return rowResult;
      rows.push(rowResult.rule);
    }
  }

  const rule: PolicyTableRule = {
    schema_name: schemaName,
    table_name: tableName,
    ...(raw.entity_type !== undefined ? { entity_type: raw.entity_type } : {}),
    ...(raw.entity_key_column !== undefined ? { entity_key_column: raw.entity_key_column } : {}),
    columns,
    rows,
  };

  return { ok: true, rule };
}

/**
 * Parse and validate an imported policy JSON string.
 * Accepts either a full `PolicyExport` bundle (`{ version: { definition: { tables } } }`)
 * or a standalone `PolicyDefinition` object (`{ tables }`).
 */
export function parsePolicyImportJson(raw: string): ParsePolicyImportResult {
  if (
    raw.length > MAX_POLICY_IMPORT_BYTES ||
    new TextEncoder().encode(raw).byteLength > MAX_POLICY_IMPORT_BYTES
  ) {
    return {
      ok: false,
      error: `Policy JSON file exceeds the maximum allowed size of ${MAX_POLICY_IMPORT_BYTES / (1024 * 1024)} MiB.`,
    };
  }

  if (raw.trim().length === 0) {
    return { ok: false, error: 'Policy JSON file is empty.' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'syntax error';
    return { ok: false, error: `Invalid JSON file: ${detail}.` };
  }

  const unsafeKey = findUnsafeJsonKey(parsed);
  if (unsafeKey !== null) {
    return {
      ok: false,
      error: `Policy JSON contains unsafe key "${unsafeKey}".`,
    };
  }

  if (!isRecord(parsed)) {
    return {
      ok: false,
      error: 'Policy JSON must be an object (PolicyExport bundle or PolicyDefinition).',
    };
  }

  let definitionCandidate: unknown;
  if ('version' in parsed) {
    if (!isRecord(parsed.version) || !('definition' in parsed.version)) {
      return {
        ok: false,
        error: 'PolicyExport JSON is missing a valid version.definition object.',
      };
    }
    if (parsed.export_version !== undefined && typeof parsed.export_version !== 'string') {
      return {
        ok: false,
        error: 'PolicyExport export_version must be a string.',
      };
    }
    definitionCandidate = parsed.version.definition;
  } else if ('tables' in parsed) {
    definitionCandidate = parsed;
  } else {
    return {
      ok: false,
      error:
        'JSON must be a PolicyExport bundle (with version.definition) or a PolicyDefinition object (with tables).',
    };
  }

  if (!isRecord(definitionCandidate) || !Array.isArray(definitionCandidate.tables)) {
    return {
      ok: false,
      error: 'Policy definition must include a "tables" array.',
    };
  }

  if (definitionCandidate.tables.length === 0) {
    return {
      ok: false,
      error: 'Policy definition must select at least one table.',
    };
  }

  const seenTables = new Set<string>();
  const tables: PolicyTableRule[] = [];
  for (let i = 0; i < definitionCandidate.tables.length; i += 1) {
    const tableResult = validateTableRule(definitionCandidate.tables[i], i, seenTables);
    if (!tableResult.ok) return tableResult;
    tables.push(tableResult.rule);
  }

  return { ok: true, definition: { tables } };
}
