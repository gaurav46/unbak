import type {
  ClassificationLabel,
  ColumnAction,
  NullReferenceBehavior,
  PolicyColumnRule,
  PolicyEnvironment,
  PolicyRowRule,
} from '../api/types';
import { isLowerEnvActionForbiddenWithParams } from './lowerEnvGuardrails';
import { normalizeRowOverride } from './transformParams';

export const MAX_TEMPLATE_BYTES = 4096;
export const MAX_TEMPLATE_PARTS = 256;
export const MAX_FILTER_CHAIN_DEPTH = 16;
export const MAX_FILTER_ARG_BYTES = 256;
export const MAX_RENDERED_TEMPLATE_BYTES = 65_536;
export const MAX_SPLIT_PARTS = 4_096;

export interface LiquidFilterSpec {
  name: string;
  category: 'Case' | 'Substring' | 'Replace & Trim' | 'Affix & Encode' | 'Utility';
  signature: string;
  description: string;
  insertSnippet: string;
}

export const LIQUID_FILTERS: readonly LiquidFilterSpec[] = [
  {
    name: 'downcase',
    category: 'Case',
    signature: 'downcase',
    description: 'Convert all characters to lowercase.',
    insertSnippet: ' | downcase',
  },
  {
    name: 'upcase',
    category: 'Case',
    signature: 'upcase',
    description: 'Convert all characters to uppercase.',
    insertSnippet: ' | upcase',
  },
  {
    name: 'capitalize',
    category: 'Case',
    signature: 'capitalize',
    description: 'Uppercase the first character and lowercase the rest.',
    insertSnippet: ' | capitalize',
  },
  {
    name: 'slice',
    category: 'Substring',
    signature: 'slice: offset[, length]',
    description: 'Extract a substring starting at character offset (negative counts from end).',
    insertSnippet: ' | slice: 0, 1',
  },
  {
    name: 'truncate',
    category: 'Substring',
    signature: 'truncate: length[, ellipsis]',
    description: 'Shorten to at most length characters, appending ellipsis (default "...").',
    insertSnippet: ' | truncate: 16',
  },
  {
    name: 'truncatewords',
    category: 'Substring',
    signature: 'truncatewords: count[, ellipsis]',
    description: 'Shorten to at most count whitespace-delimited words.',
    insertSnippet: ' | truncatewords: 3',
  },
  {
    name: 'split',
    category: 'Substring',
    signature: "split: 'sep'",
    description: 'Split string on separator (pair with size or further filters).',
    insertSnippet: " | split: ' '",
  },
  {
    name: 'replace',
    category: 'Replace & Trim',
    signature: "replace: 'from', 'to'",
    description: 'Replace every occurrence of from with to.',
    insertSnippet: " | replace: ' ', '_'",
  },
  {
    name: 'replace_first',
    category: 'Replace & Trim',
    signature: "replace_first: 'from', 'to'",
    description: 'Replace only the first occurrence of from with to.',
    insertSnippet: " | replace_first: '-', ''",
  },
  {
    name: 'remove',
    category: 'Replace & Trim',
    signature: "remove: 'substr'",
    description: 'Remove every occurrence of substr.',
    insertSnippet: " | remove: '-'",
  },
  {
    name: 'remove_first',
    category: 'Replace & Trim',
    signature: "remove_first: 'substr'",
    description: 'Remove only the first occurrence of substr.',
    insertSnippet: " | remove_first: '0'",
  },
  {
    name: 'strip',
    category: 'Replace & Trim',
    signature: 'strip',
    description: 'Trim leading and trailing whitespace.',
    insertSnippet: ' | strip',
  },
  {
    name: 'lstrip',
    category: 'Replace & Trim',
    signature: 'lstrip',
    description: 'Trim leading whitespace.',
    insertSnippet: ' | lstrip',
  },
  {
    name: 'rstrip',
    category: 'Replace & Trim',
    signature: 'rstrip',
    description: 'Trim trailing whitespace.',
    insertSnippet: ' | rstrip',
  },
  {
    name: 'prepend',
    category: 'Affix & Encode',
    signature: "prepend: 'prefix'",
    description: 'Prepend a literal string before the value.',
    insertSnippet: " | prepend: 'usr_'",
  },
  {
    name: 'append',
    category: 'Affix & Encode',
    signature: "append: 'suffix'",
    description: 'Append a literal string after the value.',
    insertSnippet: " | append: '@example.test'",
  },
  {
    name: 'url_encode',
    category: 'Affix & Encode',
    signature: 'url_encode',
    description: 'Percent-encode unsafe characters for URLs.',
    insertSnippet: ' | url_encode',
  },
  {
    name: 'size',
    category: 'Utility',
    signature: 'size',
    description: 'Return character count (or element count after split).',
    insertSnippet: ' | size',
  },
  {
    name: 'default',
    category: 'Utility',
    signature: "default: 'fallback'",
    description: 'Substitute fallback when the current value is empty.',
    insertSnippet: " | default: 'unknown'",
  },
];

const SUPPORTED_FILTER_NAMES = new Set(LIQUID_FILTERS.map((f) => f.name));

export interface ParsedFilter {
  name: string;
  args: (string | number)[];
}

export type TemplateSegment =
  | { kind: 'literal'; text: string }
  | { kind: 'placeholder'; column: string; filters: ParsedFilter[] };

export type ParseTemplateResult =
  | { ok: true; segments: TemplateSegment[]; referencedColumns: string[] }
  | { ok: false; error: string };

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function utf8ByteLen(s: string): number {
  return new TextEncoder().encode(s).length;
}

function splitTopLevel(
  input: string,
  delimiter: string,
): { ok: true; parts: string[] } | { ok: false; error: string } {
  const parts: string[] = [];
  let start = 0;
  let quote: string | null = null;
  let escape = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote !== null) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === delimiter) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  if (quote !== null) {
    return { ok: false, error: 'Unterminated quoted string in filter arguments.' };
  }
  parts.push(input.slice(start));
  return { ok: true, parts };
}

function parseQuotedString(
  raw: string,
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed.length < 2) {
    return { ok: false, error: `Expected quoted string argument, got \`${trimmed}\`.` };
  }
  const q = trimmed[0];
  if ((q !== "'" && q !== '"') || trimmed.at(-1) !== q) {
    return { ok: false, error: `Expected quoted string argument, got \`${trimmed}\`.` };
  }
  const inner = trimmed.slice(1, -1);
  let out = '';
  let escape = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (escape) {
      if (ch === 'n') out += '\n';
      else if (ch === 't') out += '\t';
      else if (ch === 'r') out += '\r';
      else out += ch;
      escape = false;
    } else if (ch === '\\') {
      escape = true;
    } else {
      out += ch;
    }
  }
  if (escape) {
    return { ok: false, error: 'Trailing backslash in quoted string argument.' };
  }
  if (utf8ByteLen(out) > MAX_FILTER_ARG_BYTES) {
    return {
      ok: false,
      error: `Filter argument exceeds maximum of ${MAX_FILTER_ARG_BYTES} bytes.`,
    };
  }
  return { ok: true, value: out };
}

function parseIntArg(
  raw: string,
  label: string,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return { ok: false, error: `Expected integer for ${label}, got \`${trimmed}\`.` };
  }
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(num)) {
    return { ok: false, error: `Integer out of range for ${label}.` };
  }
  return { ok: true, value: num };
}

function parseFilterSpec(
  raw: string,
): { ok: true; filter: ParsedFilter } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Empty filter after `|`.' };
  }
  const colonIdx = trimmed.indexOf(':');
  const name = (colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx)).trim();
  const rawArgsStr = colonIdx === -1 ? '' : trimmed.slice(colonIdx + 1).trim();

  if (!SUPPORTED_FILTER_NAMES.has(name)) {
    return { ok: false, error: `Unsupported Liquid filter \`${name}\`.` };
  }

  let rawArgs: string[] = [];
  if (rawArgsStr.length > 0) {
    const split = splitTopLevel(rawArgsStr, ',');
    if (!split.ok) return split;
    rawArgs = split.parts.map((p) => p.trim());
  }

  const expectCount = (min: number, max: number) => {
    if (rawArgs.length < min || rawArgs.length > max) {
      return min === max
        ? `Filter \`${name}\` expects ${min} argument(s), got ${rawArgs.length}.`
        : `Filter \`${name}\` expects ${min}..${max} arguments, got ${rawArgs.length}.`;
    }
    return null;
  };

  switch (name) {
    case 'downcase':
    case 'upcase':
    case 'capitalize':
    case 'strip':
    case 'lstrip':
    case 'rstrip':
    case 'size':
    case 'url_encode': {
      const err = expectCount(0, 0);
      if (err) return { ok: false, error: err };
      return { ok: true, filter: { name, args: [] } };
    }
    case 'slice': {
      const err = expectCount(1, 2);
      if (err) return { ok: false, error: err };
      const offset = parseIntArg(rawArgs[0]!, 'slice offset');
      if (!offset.ok) return offset;
      if (rawArgs.length === 2) {
        const len = parseIntArg(rawArgs[1]!, 'slice length');
        if (!len.ok) return len;
        if (len.value < 0) return { ok: false, error: 'slice length must be >= 0.' };
        return { ok: true, filter: { name, args: [offset.value, len.value] } };
      }
      return { ok: true, filter: { name, args: [offset.value] } };
    }
    case 'replace':
    case 'replace_first': {
      const err = expectCount(2, 2);
      if (err) return { ok: false, error: err };
      const a0 = parseQuotedString(rawArgs[0]!);
      if (!a0.ok) return a0;
      const a1 = parseQuotedString(rawArgs[1]!);
      if (!a1.ok) return a1;
      return { ok: true, filter: { name, args: [a0.value, a1.value] } };
    }
    case 'remove':
    case 'remove_first':
    case 'prepend':
    case 'append':
    case 'split':
    case 'default': {
      const err = expectCount(1, 1);
      if (err) return { ok: false, error: err };
      const a0 = parseQuotedString(rawArgs[0]!);
      if (!a0.ok) return a0;
      return { ok: true, filter: { name, args: [a0.value] } };
    }
    case 'truncate':
    case 'truncatewords': {
      const err = expectCount(1, 2);
      if (err) return { ok: false, error: err };
      const count = parseIntArg(rawArgs[0]!, `${name} length`);
      if (!count.ok) return count;
      if (count.value < 0) return { ok: false, error: `${name} length must be >= 0.` };
      if (rawArgs.length === 2) {
        const ell = parseQuotedString(rawArgs[1]!);
        if (!ell.ok) return ell;
        return { ok: true, filter: { name, args: [count.value, ell.value] } };
      }
      return { ok: true, filter: { name, args: [count.value] } };
    }
    default:
      return { ok: false, error: `Unsupported Liquid filter \`${name}\`.` };
  }
}

export function parseTemplate(raw: string): ParseTemplateResult {
  if (raw.length === 0) {
    return { ok: false, error: 'Template expression cannot be empty.' };
  }
  if (utf8ByteLen(raw) > MAX_TEMPLATE_BYTES) {
    return { ok: false, error: `Template exceeds maximum length of ${MAX_TEMPLATE_BYTES} bytes.` };
  }
  if (raw.includes('{%') || raw.includes('%}')) {
    return {
      ok: false,
      error:
        'Liquid control tags ({% ... %}) are forbidden; only {{ column | filter }} expressions are allowed.',
    };
  }

  const segments: TemplateSegment[] = [];
  const referencedSet = new Set<string>();
  const referencedColumns: string[] = [];
  let cursor = 0;

  while (cursor < raw.length) {
    const openIdx = raw.indexOf('{{', cursor);
    const strayClose = raw.indexOf('}}', cursor);
    if (strayClose !== -1 && (openIdx === -1 || strayClose < openIdx)) {
      return { ok: false, error: 'Unexpected closing `}}` without matching `{{`.' };
    }
    if (openIdx === -1) {
      segments.push({ kind: 'literal', text: raw.slice(cursor) });
      break;
    }
    if (openIdx > cursor) {
      segments.push({ kind: 'literal', text: raw.slice(cursor, openIdx) });
    }
    const closeIdx = raw.indexOf('}}', openIdx + 2);
    if (closeIdx === -1) {
      return { ok: false, error: 'Unclosed `{{` expression; expected matching `}}`.' };
    }
    const inner = raw.slice(openIdx + 2, closeIdx).trim();
    if (!inner) {
      return { ok: false, error: 'Empty placeholder `{{ }}`.' };
    }
    if (inner.includes('{{')) {
      return { ok: false, error: 'Nested `{{` inside placeholder expression is not allowed.' };
    }

    const pipeSplit = splitTopLevel(inner, '|');
    if (!pipeSplit.ok) return pipeSplit;
    const colName = (pipeSplit.parts[0] ?? '').trim();
    if (!IDENT_RE.test(colName)) {
      return { ok: false, error: `Invalid column identifier \`${colName}\` inside placeholder.` };
    }

    const filterRawList = pipeSplit.parts.slice(1);
    if (filterRawList.length > MAX_FILTER_CHAIN_DEPTH) {
      return {
        ok: false,
        error: `Filter chain depth exceeds maximum of ${MAX_FILTER_CHAIN_DEPTH}.`,
      };
    }

    const filters: ParsedFilter[] = [];
    for (const fRaw of filterRawList) {
      const parsed = parseFilterSpec(fRaw);
      if (!parsed.ok) return parsed;
      filters.push(parsed.filter);
    }

    if (!referencedSet.has(colName)) {
      referencedSet.add(colName);
      referencedColumns.push(colName);
    }
    segments.push({ kind: 'placeholder', column: colName, filters });
    if (segments.length > MAX_TEMPLATE_PARTS) {
      return { ok: false, error: `Template exceeds maximum of ${MAX_TEMPLATE_PARTS} segments.` };
    }
    cursor = closeIdx + 2;
  }

  return { ok: true, segments, referencedColumns };
}

export interface TemplateValidationContext {
  targetColumn: string;
  tableColumns: readonly PolicyColumnRule[];
  environment: PolicyEnvironment;
  catalogClassifications?: ReadonlyMap<string, ClassificationLabel>;
  /** Optional row rules for cycle detection across conditional row overrides. */
  tableRows?: readonly PolicyRowRule[];
  /** Optional 0-based index of the row rule currently being edited. */
  currentRowRuleIndex?: number | null;
}

export interface TemplateDependencyChip {
  column: string;
  action: ColumnAction;
  step: number;
  classification?: ClassificationLabel;
  isDirect: boolean;
}

export interface TemplateValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  referencedColumns: string[];
  dependencyChips: TemplateDependencyChip[];
  segments: TemplateSegment[];
}

export function validateTemplateExpression(
  raw: string,
  ctx: TemplateValidationContext,
): TemplateValidationResult {
  const parsed = parseTemplate(raw);
  if (!parsed.ok) {
    return {
      valid: false,
      errors: [parsed.error],
      warnings: [],
      referencedColumns: [],
      dependencyChips: [],
      segments: [],
    };
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  const byName = new Map<string, PolicyColumnRule>();
  for (const col of ctx.tableColumns) {
    byName.set(col.column, col);
  }

  for (const dep of parsed.referencedColumns) {
    if (dep === ctx.targetColumn) {
      errors.push(`Column \`${ctx.targetColumn}\` cannot reference itself (\`{{ ${dep} }}\`).`);
      continue;
    }
    const sibling = byName.get(dep);
    if (!sibling) {
      errors.push(`Referenced column \`${dep}\` does not exist in this table policy.`);
      continue;
    }
    if (sibling.action === 'drop') {
      errors.push(`Cannot reference dropped sibling column \`${dep}\`.`);
      continue;
    }
    const label = sibling.classification ?? ctx.catalogClassifications?.get(dep);
    if (
      ctx.environment === 'lower-env' &&
      label &&
      isLowerEnvActionForbiddenWithParams(
        ctx.environment,
        label,
        sibling.action,
        sibling.transform_params,
      )
    ) {
      errors.push(
        `Lower-env guardrail: cannot reference \`${dep}\` (${label}) while its action is \`${sibling.action}\`.`,
      );
    }
  }

  // Build transitive dependency graph including existing template columns to detect cycles and compute evaluation order.
  const depsByCol = new Map<string, string[]>();
  depsByCol.set(
    ctx.targetColumn,
    parsed.referencedColumns.filter((d) => byName.has(d) && d !== ctx.targetColumn),
  );

  const addDeps = (colName: string, rawTpl: string) => {
    const siblingParsed = parseTemplate(rawTpl);
    if (!siblingParsed.ok) return;
    const existing = depsByCol.get(colName) ?? [];
    const merged = new Set(existing);
    for (const d of siblingParsed.referencedColumns) {
      if (byName.has(d)) {
        merged.add(d);
      }
    }
    depsByCol.set(colName, Array.from(merged));
  };

  for (const col of ctx.tableColumns) {
    if (col.column === ctx.targetColumn) continue;
    if (col.action === 'template' && col.transform_params?.template) {
      addDeps(col.column, col.transform_params.template);
    }
  }

  if (ctx.tableRows) {
    for (let rowIdx = 0; rowIdx < ctx.tableRows.length; rowIdx += 1) {
      const rr = ctx.tableRows[rowIdx];
      if (!rr?.column_overrides) continue;
      for (const [colName, rawOv] of Object.entries(rr.column_overrides)) {
        if (
          colName === ctx.targetColumn &&
          (ctx.currentRowRuleIndex === undefined ||
            ctx.currentRowRuleIndex === null ||
            rowIdx === ctx.currentRowRuleIndex)
        ) {
          continue;
        }
        const ov = normalizeRowOverride(rawOv);
        if (ov.action === 'template' && ov.transform_params?.template) {
          addDeps(colName, ov.transform_params.template);
        }
      }
    }
  }

  // Transitive closure from targetColumn
  const closure = new Set<string>([ctx.targetColumn]);
  const queue = [ctx.targetColumn];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const d of depsByCol.get(cur) ?? []) {
      if (!closure.has(d)) {
        closure.add(d);
        queue.push(d);
      }
    }
  }

  // Topological sort (Kahn's algorithm) over closure
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of closure) {
    inDegree.set(node, 0);
  }
  for (const node of closure) {
    for (const dep of depsByCol.get(node) ?? []) {
      if (!closure.has(dep)) continue;
      inDegree.set(node, (inDegree.get(node) ?? 0) + 1);
      const list = dependents.get(dep) ?? [];
      list.push(node);
      dependents.set(dep, list);
    }
  }

  const ready: string[] = [];
  for (const col of ctx.tableColumns) {
    if (closure.has(col.column) && (inDegree.get(col.column) ?? 0) === 0) {
      ready.push(col.column);
    }
  }

  const topoOrder: string[] = [];
  while (ready.length > 0) {
    const node = ready.shift()!;
    topoOrder.push(node);
    for (const child of dependents.get(node) ?? []) {
      const next = (inDegree.get(child) ?? 1) - 1;
      inDegree.set(child, next);
      if (next === 0) {
        ready.push(child);
      }
    }
  }

  if (topoOrder.length < closure.size) {
    const cycleNodes = Array.from(closure).filter((n) => (inDegree.get(n) ?? 0) > 0);
    errors.push(`Cyclic template dependency detected: ${cycleNodes.join(' → ')}.`);
  }

  const directSet = new Set(parsed.referencedColumns);
  const dependencyChips: TemplateDependencyChip[] = topoOrder
    .filter((name) => name !== ctx.targetColumn && byName.has(name))
    .map((name, idx) => {
      const col = byName.get(name)!;
      return {
        column: name,
        action: col.action,
        step: idx + 1,
        classification: col.classification ?? ctx.catalogClassifications?.get(name),
        isDirect: directSet.has(name),
      };
    });

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    referencedColumns: parsed.referencedColumns,
    dependencyChips,
    segments: parsed.segments,
  };
}

type FilterValue = { kind: 'str'; value: string } | { kind: 'list'; values: string[] };

function assertByteCap(s: string): string {
  if (utf8ByteLen(s) > MAX_RENDERED_TEMPLATE_BYTES) {
    throw new RangeError(
      `Template output exceeds maximum rendered size of ${MAX_RENDERED_TEMPLATE_BYTES} bytes.`,
    );
  }
  return s;
}

function replaceBounded(s: string, from: string, to: string): string {
  if (from === '') return assertByteCap(s);
  const toBytes = utf8ByteLen(to);
  let out = '';
  let outBytes = 0;
  let idx = 0;
  while (idx <= s.length) {
    const match = s.indexOf(from, idx);
    if (match === -1) {
      const tail = s.slice(idx);
      outBytes += utf8ByteLen(tail);
      if (outBytes > MAX_RENDERED_TEMPLATE_BYTES) {
        throw new RangeError(
          `Template output exceeds maximum rendered size of ${MAX_RENDERED_TEMPLATE_BYTES} bytes.`,
        );
      }
      out += tail;
      break;
    }
    const chunk = s.slice(idx, match);
    outBytes += utf8ByteLen(chunk) + toBytes;
    if (outBytes > MAX_RENDERED_TEMPLATE_BYTES) {
      throw new RangeError(
        `Template output exceeds maximum rendered size of ${MAX_RENDERED_TEMPLATE_BYTES} bytes.`,
      );
    }
    out += chunk + to;
    idx = match + from.length;
  }
  return out;
}

function asString(v: FilterValue): string {
  const s = v.kind === 'str' ? v.value : v.values.join('');
  return assertByteCap(s);
}

function applyLiquidFilter(val: FilterValue, filter: ParsedFilter): FilterValue {
  switch (filter.name) {
    case 'downcase':
      return { kind: 'str', value: assertByteCap(asString(val).toLowerCase()) };
    case 'upcase':
      return { kind: 'str', value: assertByteCap(asString(val).toUpperCase()) };
    case 'capitalize': {
      const s = asString(val);
      if (!s) return { kind: 'str', value: '' };
      const chars = Array.from(s);
      const first = chars[0] ?? '';
      return {
        kind: 'str',
        value: assertByteCap(first.toUpperCase() + chars.slice(1).join('').toLowerCase()),
      };
    }
    case 'slice': {
      const chars = Array.from(asString(val));
      const offset = filter.args[0] as number;
      const len = (filter.args[1] as number | undefined) ?? 1;
      const start = offset < 0 ? Math.max(0, chars.length + offset) : offset;
      if (start >= chars.length || len <= 0) return { kind: 'str', value: '' };
      return { kind: 'str', value: chars.slice(start, start + len).join('') };
    }
    case 'replace': {
      const from = filter.args[0] as string;
      const to = filter.args[1] as string;
      const s = asString(val);
      return { kind: 'str', value: replaceBounded(s, from, to) };
    }
    case 'replace_first': {
      const from = filter.args[0] as string;
      const to = filter.args[1] as string;
      const s = asString(val);
      return { kind: 'str', value: assertByteCap(from === '' ? s : s.replace(from, to)) };
    }
    case 'remove': {
      const sub = filter.args[0] as string;
      const s = asString(val);
      return { kind: 'str', value: sub === '' ? s : s.split(sub).join('') };
    }
    case 'remove_first': {
      const sub = filter.args[0] as string;
      const s = asString(val);
      return { kind: 'str', value: sub === '' ? s : s.replace(sub, '') };
    }
    case 'strip':
      return { kind: 'str', value: asString(val).trim() };
    case 'lstrip':
      return { kind: 'str', value: asString(val).trimStart() };
    case 'rstrip':
      return { kind: 'str', value: asString(val).trimEnd() };
    case 'prepend':
      return { kind: 'str', value: assertByteCap(`${filter.args[0] as string}${asString(val)}`) };
    case 'append':
      return { kind: 'str', value: assertByteCap(`${asString(val)}${filter.args[0] as string}`) };
    case 'truncate': {
      const maxLen = filter.args[0] as number;
      const ellipsis = (filter.args[1] as string | undefined) ?? '...';
      const chars = Array.from(asString(val));
      if (chars.length <= maxLen) return { kind: 'str', value: chars.join('') };
      const ellChars = Array.from(ellipsis);
      const keep = Math.max(0, maxLen - ellChars.length);
      return { kind: 'str', value: assertByteCap(chars.slice(0, keep).join('') + ellipsis) };
    }
    case 'truncatewords': {
      const maxWords = filter.args[0] as number;
      const ellipsis = (filter.args[1] as string | undefined) ?? '...';
      const words = asString(val).trim().split(/\s+/).filter(Boolean);
      if (words.length <= maxWords) return { kind: 'str', value: words.join(' ') };
      return {
        kind: 'str',
        value: assertByteCap(`${words.slice(0, maxWords).join(' ')}${ellipsis}`),
      };
    }
    case 'split': {
      const sep = filter.args[0] as string;
      const s = asString(val);
      const parts = sep === '' ? Array.from(s) : s.split(sep);
      if (parts.length > MAX_SPLIT_PARTS) {
        throw new RangeError(`Template split filter exceeds maximum of ${MAX_SPLIT_PARTS} parts.`);
      }
      return { kind: 'list', values: parts };
    }
    case 'size':
      return {
        kind: 'str',
        value: String(val.kind === 'list' ? val.values.length : Array.from(val.value).length),
      };
    case 'default': {
      const s = asString(val);
      return {
        kind: 'str',
        value: assertByteCap(s.length === 0 ? (filter.args[0] as string) : s),
      };
    }
    case 'url_encode': {
      return {
        kind: 'str',
        value: assertByteCap(
          encodeURIComponent(asString(val))
            .replaceAll('%20', '+')
            .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
        ),
      };
    }
    default:
      return val;
  }
}

export function evaluateTemplateRow(
  segments: readonly TemplateSegment[],
  onNullReference: NullReferenceBehavior,
  lookup: (column: string) => string | null | undefined,
): string | null {
  let out = '';
  for (const seg of segments) {
    if (seg.kind === 'literal') {
      out = assertByteCap(out + seg.text);
    } else {
      const raw = lookup(seg.column);
      if (raw === null || raw === undefined) {
        if (onNullReference === 'propagate_null') {
          return null;
        }
        let cur: FilterValue = { kind: 'str', value: '' };
        for (const f of seg.filters) {
          cur = applyLiquidFilter(cur, f);
        }
        out = assertByteCap(out + asString(cur));
      } else {
        assertByteCap(raw);
        let cur: FilterValue = { kind: 'str', value: raw };
        for (const f of seg.filters) {
          cur = applyLiquidFilter(cur, f);
        }
        out = assertByteCap(out + asString(cur));
      }
    }
  }
  return out;
}
