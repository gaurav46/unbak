import type {
  CatalogColumn,
  CatalogTable,
  ClassificationLabel,
  LogicalTypeParam,
  PolicyColumnRule,
  PolicyEnvironment,
  PolicyTableRule,
  PolicyVirtualForeignKey,
} from '../api/types';
import { getPresetLowerEnvBlockReason, isLowerEnvActionForbidden } from './lowerEnvGuardrails';

export const MAX_ALGEBRAIC_EXPR_LEN = 4096;
export const MAX_ALGEBRAIC_AST_DEPTH = 64;
export const MAX_ALGEBRAIC_AST_NODES = 256;

const NUMERIC_TYPE_RE =
  /^(int|int8|int16|int32|int64|uint8|uint16|uint32|uint64|u_int8|u_int16|u_int32|u_int64|bigint|smallint|tinyint|integer|float|float32|float64|double|real|decimal|numeric|number|money|smallmoney)(\s*\([^)]*\))?$/i;

const CLASSIFICATION_LABELS: ReadonlySet<string> = new Set<ClassificationLabel>([
  'phi.direct',
  'phi.quasi',
  'pii',
  'secret',
  'confidential',
  'public',
  'free_text_possible_phi',
]);

function isClassificationLabel(value: string | null | undefined): value is ClassificationLabel {
  return typeof value === 'string' && CLASSIFICATION_LABELS.has(value);
}

function formatLogicalTypeParam(target: LogicalTypeParam): string {
  if (typeof target === 'string') return target;
  if ('decimal' in target) {
    return `decimal(${target.decimal.precision},${target.decimal.scale})`;
  }
  return `fixed_size_binary(${target.fixed_size_binary})`;
}

/**
 * Resolve a column's effective output type after accounting for `cast` rules, mirroring
 * `crates/unbak-policy/src/subset.rs`.
 */
export function resolveColumnOutputType(
  colRule: Pick<PolicyColumnRule, 'action' | 'transform_params'> | null | undefined,
  colMeta: Pick<CatalogColumn, 'logical_type' | 'native_type'> | null | undefined,
): string | null {
  if (colRule?.action === 'cast' && colRule.transform_params?.target_type != null) {
    return formatLogicalTypeParam(colRule.transform_params.target_type);
  }
  const metaType = colMeta?.logical_type || colMeta?.native_type;
  return metaType || null;
}

/**
 * Return `true` when a catalog column's logical or native data type is numeric and eligible for
 * `algebraic` or `cross_table_sum` rules.
 */
export function isNumericColumnType(typeName: string | null | undefined): boolean {
  if (!typeName) return false;
  const normalized = typeName.trim().toLowerCase();
  if (NUMERIC_TYPE_RE.test(normalized)) return true;
  if (
    normalized.startsWith('decimal') ||
    normalized.startsWith('numeric') ||
    normalized.startsWith('int') ||
    normalized.startsWith('uint') ||
    normalized.startsWith('u_int') ||
    normalized.startsWith('float') ||
    normalized.startsWith('double')
  ) {
    return true;
  }
  return false;
}

type Token =
  | { kind: 'number'; raw: string }
  | { kind: 'ident'; name: string }
  | { kind: 'op'; op: '+' | '-' | '*' | '/' }
  | { kind: 'lparen' }
  | { kind: 'rparen' };

function tokenize(expr: string): { ok: true; tokens: Token[] } | { ok: false; error: string } {
  const tokens: Token[] = [];
  let i = 0;
  const n = expr.length;
  while (i < n) {
    const ch = expr[i];
    if (ch === undefined) break;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/') {
      tokens.push({ kind: 'op', op: ch });
      i += 1;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen' });
      i += 1;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      const start = i;
      let sawDot = false;
      while (i < n) {
        const c = expr[i];
        if (c === undefined) break;
        if (c >= '0' && c <= '9') {
          i += 1;
        } else if (c === '.' && !sawDot) {
          sawDot = true;
          i += 1;
        } else {
          break;
        }
      }
      const raw = expr.slice(start, i);
      if (raw.endsWith('.')) {
        return { ok: false, error: `Invalid numeric literal "${raw}" at position ${start + 1}.` };
      }
      tokens.push({ kind: 'number', raw });
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      const start = i;
      while (i < n) {
        const c = expr[i];
        if (c === undefined) break;
        if (
          (c >= 'a' && c <= 'z') ||
          (c >= 'A' && c <= 'Z') ||
          (c >= '0' && c <= '9') ||
          c === '_'
        ) {
          i += 1;
        } else {
          break;
        }
      }
      tokens.push({ kind: 'ident', name: expr.slice(start, i) });
      continue;
    }
    return { ok: false, error: `Unexpected character "${ch}" at position ${i + 1}.` };
  }
  return { ok: true, tokens };
}

export interface ParsedAlgebraicResult {
  ok: true;
  referencedColumns: string[];
}

export interface ParseAlgebraicFailure {
  ok: false;
  error: string;
}

/**
 * Bounded recursive-descent parser mirroring `crates/unbak-policy/src/algebraic.rs`.
 * Supports `+`, `-`, `*`, `/`, unary `+`/`-`, parentheses, numeric literals, and column names.
 */
export function parseAlgebraicExpression(
  raw: string,
): ParsedAlgebraicResult | ParseAlgebraicFailure {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'Expression cannot be empty.' };
  }
  if (trimmed.length > MAX_ALGEBRAIC_EXPR_LEN) {
    return {
      ok: false,
      error: `Expression exceeds maximum length of ${MAX_ALGEBRAIC_EXPR_LEN} characters.`,
    };
  }
  const lex = tokenize(trimmed);
  if (!lex.ok) return lex;
  const { tokens } = lex;
  if (tokens.length === 0) {
    return { ok: false, error: 'Expression cannot be empty.' };
  }

  let pos = 0;
  let nodes = 0;
  const seen = new Set<string>();
  const referencedColumns: string[] = [];

  const bumpNode = (): string | null => {
    nodes += 1;
    if (nodes > MAX_ALGEBRAIC_AST_NODES) {
      return `Expression exceeds maximum complexity of ${MAX_ALGEBRAIC_AST_NODES} AST nodes.`;
    }
    return null;
  };

  const parseAddSub = (depth: number): string | null => {
    if (depth > MAX_ALGEBRAIC_AST_DEPTH) {
      return `Expression exceeds maximum nesting depth of ${MAX_ALGEBRAIC_AST_DEPTH}.`;
    }
    const leftErr = parseMulDiv(depth + 1);
    if (leftErr) return leftErr;
    while (pos < tokens.length) {
      const tok = tokens[pos];
      if (tok && tok.kind === 'op' && (tok.op === '+' || tok.op === '-')) {
        pos += 1;
        const nodeErr = bumpNode();
        if (nodeErr) return nodeErr;
        const rightErr = parseMulDiv(depth + 1);
        if (rightErr) return rightErr;
      } else {
        break;
      }
    }
    return null;
  };

  const parseMulDiv = (depth: number): string | null => {
    if (depth > MAX_ALGEBRAIC_AST_DEPTH) {
      return `Expression exceeds maximum nesting depth of ${MAX_ALGEBRAIC_AST_DEPTH}.`;
    }
    const leftErr = parseUnary(depth + 1);
    if (leftErr) return leftErr;
    while (pos < tokens.length) {
      const tok = tokens[pos];
      if (tok && tok.kind === 'op' && (tok.op === '*' || tok.op === '/')) {
        pos += 1;
        const nodeErr = bumpNode();
        if (nodeErr) return nodeErr;
        const rightErr = parseUnary(depth + 1);
        if (rightErr) return rightErr;
      } else {
        break;
      }
    }
    return null;
  };

  const parseUnary = (depth: number): string | null => {
    if (depth > MAX_ALGEBRAIC_AST_DEPTH) {
      return `Expression exceeds maximum nesting depth of ${MAX_ALGEBRAIC_AST_DEPTH}.`;
    }
    const tok = tokens[pos];
    if (tok && tok.kind === 'op' && (tok.op === '+' || tok.op === '-')) {
      pos += 1;
      const nodeErr = bumpNode();
      if (nodeErr) return nodeErr;
      return parseUnary(depth + 1);
    }
    return parsePrimary(depth + 1);
  };

  const parsePrimary = (depth: number): string | null => {
    if (depth > MAX_ALGEBRAIC_AST_DEPTH) {
      return `Expression exceeds maximum nesting depth of ${MAX_ALGEBRAIC_AST_DEPTH}.`;
    }
    const tok = tokens[pos];
    if (!tok) {
      return 'Unexpected end of expression.';
    }
    if (tok.kind === 'number') {
      pos += 1;
      return bumpNode();
    }
    if (tok.kind === 'ident') {
      pos += 1;
      if (!seen.has(tok.name)) {
        seen.add(tok.name);
        referencedColumns.push(tok.name);
      }
      return bumpNode();
    }
    if (tok.kind === 'lparen') {
      pos += 1;
      const innerErr = parseAddSub(depth + 1);
      if (innerErr) return innerErr;
      const close = tokens[pos];
      if (!close || close.kind !== 'rparen') {
        return 'Missing closing parenthesis ")".';
      }
      pos += 1;
      return null;
    }
    return `Unexpected token "${tok.kind === 'op' ? tok.op : ')'}" in expression.`;
  };

  const err = parseAddSub(0);
  if (err) return { ok: false, error: err };
  const extra = tokens[pos];
  if (extra) {
    const label =
      extra.kind === 'ident'
        ? extra.name
        : extra.kind === 'number'
          ? extra.raw
          : extra.kind === 'op'
            ? extra.op
            : extra.kind === 'lparen'
              ? '('
              : ')';
    return { ok: false, error: `Unexpected trailing token "${label}".` };
  }
  return { ok: true, referencedColumns };
}

export interface AlgebraicValidationContext {
  targetColumn: string;
  tableColumns: readonly PolicyColumnRule[];
  catalogColumns?: ReadonlyMap<string, CatalogColumn>;
  environment: PolicyEnvironment;
  catalogClassifications?: ReadonlyMap<string, ClassificationLabel>;
}

export interface AlgebraicValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  referencedColumns: string[];
}

export function validateAlgebraicExpression(
  expression: string,
  ctx: AlgebraicValidationContext,
): AlgebraicValidationResult {
  const parsed = parseAlgebraicExpression(expression);
  if (!parsed.ok) {
    return { valid: false, errors: [parsed.error], warnings: [], referencedColumns: [] };
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  const colByName = new Map(ctx.tableColumns.map((c) => [c.column, c]));

  const targetMeta = ctx.catalogColumns?.get(ctx.targetColumn);
  if (targetMeta && !isNumericColumnType(targetMeta.logical_type || targetMeta.native_type)) {
    errors.push(
      `Target column "${ctx.targetColumn}" has non-numeric type "${targetMeta.logical_type || targetMeta.native_type}".`,
    );
  }

  for (const ref of parsed.referencedColumns) {
    if (ref === ctx.targetColumn) {
      errors.push(`Expression cannot reference target column "${ctx.targetColumn}" (self-cycle).`);
      continue;
    }
    const sibling = colByName.get(ref);
    if (!sibling) {
      errors.push(`Unknown column "${ref}" in this table.`);
      continue;
    }
    if (sibling.action === 'drop') {
      errors.push(`Referenced column "${ref}" is dropped and unavailable for algebraic formulas.`);
      continue;
    }
    const siblingMeta = ctx.catalogColumns?.get(ref);
    if (siblingMeta && !isNumericColumnType(siblingMeta.logical_type || siblingMeta.native_type)) {
      errors.push(
        `Referenced column "${ref}" has non-numeric type "${siblingMeta.logical_type || siblingMeta.native_type}".`,
      );
    }
    const label = sibling.classification ?? ctx.catalogClassifications?.get(ref);
    if (
      ctx.environment === 'lower-env' &&
      label &&
      isLowerEnvActionForbidden(ctx.environment, label, sibling.action)
    ) {
      errors.push(
        `Lower-env guardrail: referenced sensitive column "${ref}" (${label}) must be masked before use in an algebraic formula.`,
      );
    }
  }

  // Detect cycles across algebraic sibling rules in this table.
  const deps = new Map<string, string[]>();
  deps.set(ctx.targetColumn, parsed.referencedColumns);
  for (const col of ctx.tableColumns) {
    if (col.column === ctx.targetColumn) continue;
    if (col.action === 'algebraic' && col.transform_params?.expression) {
      const sub = parseAlgebraicExpression(col.transform_params.expression);
      if (sub.ok) {
        deps.set(col.column, sub.referencedColumns);
      }
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const hasCycleFrom = (node: string, path: string[]): string[] | null => {
    if (visiting.has(node)) {
      const startIdx = path.indexOf(node);
      return [...path.slice(startIdx), node];
    }
    if (visited.has(node)) return null;
    visiting.add(node);
    const nextPath = [...path, node];
    for (const dep of deps.get(node) ?? []) {
      const cycle = hasCycleFrom(dep, nextPath);
      if (cycle) return cycle;
    }
    visiting.delete(node);
    visited.add(node);
    return null;
  };

  const cycle = hasCycleFrom(ctx.targetColumn, []);
  if (cycle) {
    errors.push(`Cyclic algebraic dependency detected: ${cycle.join(' -> ')}.`);
  }

  if (parsed.referencedColumns.length === 0) {
    warnings.push(
      'Expression evaluates to a constant numeric literal (no sibling columns referenced).',
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    referencedColumns: parsed.referencedColumns,
  };
}

export interface CrossTableSumValidationContext {
  parentTable: PolicyTableRule;
  targetColumn: string;
  allTables: readonly PolicyTableRule[];
  catalogTables?: ReadonlyMap<string, CatalogTable>;
  virtualForeignKeys?: readonly PolicyVirtualForeignKey[];
  environment: PolicyEnvironment;
}

export interface CrossTableSumValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

function formatTableKey(schema: string, table: string): string {
  return `${schema}.${table}`;
}

function isNonEmittingTableMode(mode: PolicyTableRule['mode']): boolean {
  return mode === 'truncate' || mode === 'preserve_destination';
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

function findTablePolicy(
  allTables: readonly PolicyTableRule[],
  tableName: string,
): PolicyTableRule | undefined {
  return allTables.find(
    (t) => formatTableKey(t.schema_name, t.table_name) === tableName || t.table_name === tableName,
  );
}

function detectTableDepCycle(
  deps: ReadonlyMap<string, ReadonlySet<string>>,
  startNode?: string,
): string[] | null {
  const state = new Map<string, 'visiting' | 'visited'>();
  const stack: string[] = [];

  const dfs = (node: string): string[] | null => {
    state.set(node, 'visiting');
    stack.push(node);

    for (const next of deps.get(node) ?? []) {
      const nextState = state.get(next);
      if (nextState === 'visiting') {
        const pos = stack.indexOf(next);
        if (pos !== -1) {
          return [...stack.slice(pos), next];
        }
      } else if (nextState === undefined) {
        const cycle = dfs(next);
        if (cycle) return cycle;
      }
    }

    stack.pop();
    state.set(node, 'visited');
    return null;
  };

  if (startNode && deps.has(startNode)) {
    const cycle = dfs(startNode);
    if (cycle) return cycle;
  }

  for (const node of deps.keys()) {
    if (!state.has(node)) {
      const cycle = dfs(node);
      if (cycle) return cycle;
    }
  }

  return null;
}

export function validateCrossTableSumConfig(
  params: {
    child_table?: string | null;
    child_column?: string | null;
    child_key_columns?: readonly string[] | null;
    parent_key_columns?: readonly string[] | null;
    foreign_key_name?: string | null;
  },
  ctx: CrossTableSumValidationContext,
): CrossTableSumValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const childTableName = params.child_table?.trim() ?? '';
  const childColumnName = params.child_column?.trim() ?? '';
  const childKeys = params.child_key_columns ?? [];
  const parentKeys = params.parent_key_columns ?? [];
  const fkName = params.foreign_key_name?.trim() ?? '';

  if (!childTableName) {
    errors.push('Select a child table to aggregate.');
  }
  if (!childColumnName) {
    errors.push('Select a numeric child column to sum.');
  }
  if (childKeys.length === 0 || parentKeys.length === 0) {
    errors.push('Select a foreign-key join relationship between the child and parent tables.');
  } else if (childKeys.length !== parentKeys.length) {
    errors.push('Child key columns and parent key columns must have the same length.');
  }

  const parentFullKey = formatTableKey(ctx.parentTable.schema_name, ctx.parentTable.table_name);
  const parentCatalog = ctx.catalogTables?.get(parentFullKey);

  // Target column on the parent table must be numeric (compiler.rs:1939-1948).
  if (parentCatalog) {
    const targetMeta = parentCatalog.columns.find((c) => c.name === ctx.targetColumn);
    if (targetMeta && !isNumericColumnType(targetMeta.logical_type || targetMeta.native_type)) {
      errors.push(
        `Target column "${ctx.targetColumn}" has non-numeric type "${targetMeta.logical_type || targetMeta.native_type}".`,
      );
    }
  }

  const childPolicy = childTableName ? findTablePolicy(ctx.allTables, childTableName) : undefined;
  const normalizedChildKey = childPolicy
    ? formatTableKey(childPolicy.schema_name, childPolicy.table_name)
    : childTableName;
  const isSelfCycle = Boolean(normalizedChildKey && normalizedChildKey === parentFullKey);

  if (isSelfCycle) {
    errors.push('Child table cannot be the same as the parent table (self-rollup cycle).');
  } else if (childTableName) {
    // Child table must be allow-listed and emit rows (subset.rs:956-976).
    if (!childPolicy) {
      errors.push(`Child table "${childTableName}" is not allow-listed in the policy.`);
    } else if (isNonEmittingTableMode(childPolicy.mode)) {
      errors.push(
        `Child table "${childTableName}" uses "${childPolicy.mode}" mode, which does not emit rows for aggregation.`,
      );
    }
  }

  const childCatalog = normalizedChildKey
    ? (ctx.catalogTables?.get(normalizedChildKey) ?? ctx.catalogTables?.get(childTableName))
    : undefined;
  const childColMeta =
    childCatalog && childColumnName
      ? childCatalog.columns.find((c) => c.name === childColumnName)
      : undefined;
  const colRule =
    childPolicy && childColumnName
      ? childPolicy.columns.find((c) => c.column === childColumnName)
      : undefined;

  if (childTableName && childColumnName) {
    if (childCatalog && !childColMeta) {
      errors.push(`Column "${childColumnName}" does not exist on "${childTableName}".`);
    }

    if (childPolicy) {
      if (!colRule) {
        errors.push(
          `Child column "${childTableName}.${childColumnName}" is not allow-listed in the policy.`,
        );
      } else if (colRule.action === 'drop') {
        errors.push(
          `Child column "${childTableName}.${childColumnName}" is dropped and cannot be aggregated.`,
        );
      }
    }

    // Check effective child output type, accounting for `cast` (subset.rs:1020-1032).
    const childOutputType = resolveColumnOutputType(colRule, childColMeta);
    if (childOutputType && !isNumericColumnType(childOutputType)) {
      errors.push(
        `Child column "${childTableName}.${childColumnName}" has non-numeric type "${childOutputType}".`,
      );
    }

    // Full lower-env guardrails across column rule, catalog classification, and conditional row rules (subset.rs:1035-1061).
    if (childPolicy && colRule && ctx.environment === 'lower-env') {
      const catalogLabel = isClassificationLabel(childColMeta?.classification_label)
        ? childColMeta.classification_label
        : null;
      const childLabels: (ClassificationLabel | null | undefined)[] = [
        colRule.classification,
        catalogLabel,
      ];

      const colBlockReason = getPresetLowerEnvBlockReason(ctx.environment, childLabels, {
        action: colRule.action,
        transform_params: colRule.transform_params ?? null,
      });
      if (colBlockReason) {
        errors.push(
          `Lower-env guardrail on "${childTableName}.${childColumnName}": ${colBlockReason}.`,
        );
      }

      for (const rowRule of childPolicy.rows ?? []) {
        const override = rowRule.column_overrides?.[childColumnName];
        if (!override) continue;
        const overridePreset =
          typeof override === 'string'
            ? { action: override, transform_params: null }
            : { action: override.action, transform_params: override.transform_params ?? null };
        const rowBlockReason = getPresetLowerEnvBlockReason(
          ctx.environment,
          childLabels,
          overridePreset,
        );
        if (rowBlockReason) {
          errors.push(
            `Lower-env guardrail on conditional row rule for "${childTableName}.${childColumnName}": ${rowBlockReason}.`,
          );
          break;
        }
      }
    }
  }

  // Validate key column existence in catalog metadata and foreign_key_name match (subset.rs:1075-1121).
  if (childKeys.length > 0 && parentKeys.length > 0 && childKeys.length === parentKeys.length) {
    if (childCatalog) {
      const childColNames = new Set(childCatalog.columns.map((c) => c.name));
      for (const ck of childKeys) {
        if (!childColNames.has(ck)) {
          errors.push(`Child key column "${childTableName}.${ck}" does not exist in catalog.`);
        }
      }
    }

    if (parentCatalog) {
      const parentColNames = new Set(parentCatalog.columns.map((c) => c.name));
      for (const pk of parentKeys) {
        if (!parentColNames.has(pk)) {
          errors.push(`Parent key column "${parentFullKey}.${pk}" does not exist in catalog.`);
        }
      }
    }

    if (fkName && (childCatalog || ctx.virtualForeignKeys !== undefined)) {
      const matchesPhysical =
        childCatalog?.foreign_keys.some(
          (fk) =>
            fk.constraint_name === fkName &&
            formatTableKey(fk.referenced_schema, fk.referenced_table) === parentFullKey &&
            stringArraysEqual(fk.columns, childKeys) &&
            stringArraysEqual(fk.referenced_columns, parentKeys),
        ) ?? false;
      const matchesVirtual = (ctx.virtualForeignKeys ?? []).some(
        (vfk) =>
          vfk.name === fkName &&
          formatTableKey(vfk.child_schema, vfk.child_table) === normalizedChildKey &&
          formatTableKey(vfk.parent_schema, vfk.parent_table) === parentFullKey &&
          stringArraysEqual(vfk.child_columns, childKeys) &&
          stringArraysEqual(vfk.parent_columns, parentKeys),
      );
      if (!matchesPhysical && !matchesVirtual) {
        errors.push(
          `Foreign key "${fkName}" does not match any physical or virtual FK from "${childTableName}" to "${parentFullKey}" with the specified key columns.`,
        );
      }
    }
  }

  // Multi-table cross_table_sum cycle detection across allTables including the pending draft edge (subset.rs:1158-1222).
  if (normalizedChildKey && !isSelfCycle) {
    const deps = new Map<string, Set<string>>();
    const addEdge = (from: string, to: string) => {
      let set = deps.get(from);
      if (!set) {
        set = new Set<string>();
        deps.set(from, set);
      }
      set.add(to);
    };

    for (const table of ctx.allTables) {
      if (isNonEmittingTableMode(table.mode)) continue;
      const tableKey = formatTableKey(table.schema_name, table.table_name);
      for (const col of table.columns) {
        if (tableKey === parentFullKey && col.column === ctx.targetColumn) continue;
        if (col.action !== 'cross_table_sum') continue;
        const depRaw = col.transform_params?.child_table?.trim();
        if (!depRaw) continue;
        const depPolicy = findTablePolicy(ctx.allTables, depRaw);
        const depKey = depPolicy
          ? formatTableKey(depPolicy.schema_name, depPolicy.table_name)
          : depRaw;
        addEdge(tableKey, depKey);
      }
    }

    if (!isNonEmittingTableMode(ctx.parentTable.mode)) {
      addEdge(parentFullKey, normalizedChildKey);
    }

    const cycle = detectTableDepCycle(deps, parentFullKey);
    if (cycle) {
      errors.push(`Cross-table sum rollup cycle detected: ${cycle.join(' -> ')}.`);
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}
