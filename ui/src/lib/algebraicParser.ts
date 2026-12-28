import type {
  CatalogColumn,
  CatalogTable,
  ClassificationLabel,
  PolicyColumnRule,
  PolicyEnvironment,
  PolicyTableRule,
} from '../api/types';
import { isLowerEnvActionForbidden } from './lowerEnvGuardrails';

export const MAX_ALGEBRAIC_EXPR_LEN = 4096;
export const MAX_ALGEBRAIC_AST_DEPTH = 64;
export const MAX_ALGEBRAIC_AST_NODES = 256;

const NUMERIC_TYPE_RE =
  /^(int|int8|int16|int32|int64|uint8|uint16|uint32|uint64|bigint|smallint|tinyint|integer|float|float32|float64|double|real|decimal|numeric|number|money|smallmoney)(\s*\([^)]*\))?$/i;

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
  environment: PolicyEnvironment;
}

export interface CrossTableSumValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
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

  const parentFullKey = `${ctx.parentTable.schema_name}.${ctx.parentTable.table_name}`;
  if (childTableName && childTableName === parentFullKey) {
    errors.push('Child table cannot be the same as the parent table (self-rollup cycle).');
  }

  if (childTableName && ctx.catalogTables) {
    const childCatalog = ctx.catalogTables.get(childTableName);
    if (childCatalog && childColumnName) {
      const childColMeta = childCatalog.columns.find((c) => c.name === childColumnName);
      if (!childColMeta) {
        errors.push(`Column "${childColumnName}" does not exist on "${childTableName}".`);
      } else if (!isNumericColumnType(childColMeta.logical_type || childColMeta.native_type)) {
        errors.push(
          `Child column "${childTableName}.${childColumnName}" has non-numeric type "${childColMeta.logical_type || childColMeta.native_type}".`,
        );
      }
    }
  }

  if (childTableName && childColumnName) {
    const childPolicy = ctx.allTables.find(
      (t) =>
        `${t.schema_name}.${t.table_name}` === childTableName || t.table_name === childTableName,
    );
    if (childPolicy) {
      const colRule = childPolicy.columns.find((c) => c.column === childColumnName);
      if (colRule?.action === 'drop') {
        errors.push(
          `Child column "${childTableName}.${childColumnName}" is dropped and cannot be aggregated.`,
        );
      }
      if (colRule && colRule.action === 'keep' && ctx.environment === 'lower-env') {
        const label = colRule.classification;
        if (label && isLowerEnvActionForbidden(ctx.environment, label, colRule.action)) {
          errors.push(
            `Lower-env guardrail: child column "${childTableName}.${childColumnName}" (${label}) must be masked before cross-table summation.`,
          );
        }
      }
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}
