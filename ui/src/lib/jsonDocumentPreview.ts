import type {
  ColumnAction,
  JsonSchemaNode,
  JsonValueKind,
  PathRuleParam,
  TransformParams,
} from '../api/types';
import { isCompositeLeafActionSupported } from './transformParams';

export interface HybridSchemaTreeNode {
  node: JsonSchemaNode;
  children: HybridSchemaTreeNode[];
}

export interface SingleDocumentTreeNode {
  /** Exact instance path for React keys (e.g. `$.items[0].code`). */
  instancePath: string;
  /** Normalized JSONPath for rule assignment (e.g. `$.items[*].code`). */
  normalizedPath: string;
  /** Display key segment (e.g. `ssn`, `[0]`, `$`). */
  key: string;
  depth: number;
  valueType: JsonValueKind;
  isLeaf: boolean;
  /** Leaf preview value (already masked by worker `SampleMasker`). */
  leafValue: string | null;
  children: SingleDocumentTreeNode[];
}

export interface JsonMaskPreviewResult {
  original: unknown;
  transformed: unknown;
  matchedPaths: Set<string>;
  transformedPaths: Set<string>;
  unsupportedRules: PathRuleParam[];
}

const MAX_PREVIEW_DEPTH = 16;
const MAX_PREVIEW_STEPS = 4096;

function isUnsafeObjectKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

function formatChildFieldPath(parent: string, key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key)
    ? `${parent}.${key}`
    : `${parent}['${key.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}']`;
}

/**
 * Build a deterministic hierarchical tree from flat discovered [`JsonSchemaNode`] records.
 */
export function buildHybridSchemaTree(nodes: readonly JsonSchemaNode[]): HybridSchemaTreeNode[] {
  if (nodes.length === 0) return [];
  const byPath = new Map<string, HybridSchemaTreeNode>();
  for (const node of nodes) {
    byPath.set(node.path, { node, children: [] });
  }
  const roots: HybridSchemaTreeNode[] = [];
  for (const node of nodes) {
    const entry = byPath.get(node.path);
    if (!entry) continue;
    const parent = node.parent_path ? byPath.get(node.parent_path) : undefined;
    if (parent && parent !== entry) {
      parent.children.push(entry);
    } else {
      roots.push(entry);
    }
  }
  return roots;
}

function inferJsonValueKind(value: unknown): JsonValueKind {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  return 'string';
}

/**
 * Build a nested tree from a single leaf-masked sample JSON document for Single view inspection.
 */
export function buildSingleDocumentTree(
  doc: unknown,
  instancePath = '$',
  normalizedPath = '$',
  key = '$',
  depth = 0,
  budget: { steps: number } = { steps: 0 },
): SingleDocumentTreeNode {
  const valueType = inferJsonValueKind(doc);
  budget.steps += 1;
  if (depth >= MAX_PREVIEW_DEPTH || budget.steps > MAX_PREVIEW_STEPS) {
    return {
      instancePath,
      normalizedPath,
      key,
      depth,
      valueType,
      isLeaf: true,
      leafValue:
        doc === null || doc === undefined
          ? 'null'
          : typeof doc === 'object'
            ? Array.isArray(doc)
              ? '[...]'
              : '{...}'
            : typeof doc === 'string' || typeof doc === 'number' || typeof doc === 'boolean'
              ? String(doc)
              : JSON.stringify(doc),
      children: [],
    };
  }
  if (Array.isArray(doc)) {
    const children: SingleDocumentTreeNode[] = [];
    for (let idx = 0; idx < doc.length; idx += 1) {
      if (budget.steps >= MAX_PREVIEW_STEPS) break;
      children.push(
        buildSingleDocumentTree(
          doc[idx],
          `${instancePath}[${idx}]`,
          `${normalizedPath}[*]`,
          `[${idx}]`,
          depth + 1,
          budget,
        ),
      );
    }
    return {
      instancePath,
      normalizedPath,
      key,
      depth,
      valueType: 'array',
      isLeaf: false,
      leafValue: null,
      children,
    };
  }
  if (doc !== null && typeof doc === 'object') {
    const obj = doc as Record<string, unknown>;
    const children: SingleDocumentTreeNode[] = [];
    for (const [childKey, childVal] of Object.entries(obj)) {
      if (budget.steps >= MAX_PREVIEW_STEPS) break;
      children.push(
        buildSingleDocumentTree(
          childVal,
          formatChildFieldPath(instancePath, childKey),
          formatChildFieldPath(normalizedPath, childKey),
          childKey,
          depth + 1,
          budget,
        ),
      );
    }
    return {
      instancePath,
      normalizedPath,
      key,
      depth,
      valueType: 'object',
      isLeaf: false,
      leafValue: null,
      children,
    };
  }
  return {
    instancePath,
    normalizedPath,
    key,
    depth,
    valueType,
    isLeaf: true,
    leafValue:
      doc === null || doc === undefined
        ? 'null'
        : typeof doc === 'string' || typeof doc === 'number' || typeof doc === 'boolean'
          ? String(doc)
          : JSON.stringify(doc),
    children: [],
  };
}

interface ParsedSegment {
  kind: 'field' | 'index' | 'wildcard' | 'recursive_field' | 'recursive_wildcard';
  value: string;
}

/**
 * Parse a JSONPath expression into normalized matching segments.
 */
export function parseJsonPathSegments(expr: string): ParsedSegment[] {
  const trimmed = expr.trim();
  if (!trimmed.startsWith('$')) return [];
  const out: ParsedSegment[] = [];
  let i = 1;
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (ch === '.') {
      if (trimmed[i + 1] === '.') {
        i += 2;
        if (trimmed[i] === '*') {
          out.push({ kind: 'recursive_wildcard', value: '*' });
          i += 1;
        } else {
          const start = i;
          while (i < trimmed.length && trimmed[i] !== '.' && trimmed[i] !== '[') i += 1;
          const name = trimmed.slice(start, i);
          if (name) out.push({ kind: 'recursive_field', value: name });
        }
      } else {
        i += 1;
        if (trimmed[i] === '*') {
          out.push({ kind: 'wildcard', value: '*' });
          i += 1;
        } else {
          const start = i;
          while (i < trimmed.length && trimmed[i] !== '.' && trimmed[i] !== '[') i += 1;
          const name = trimmed.slice(start, i);
          if (name) out.push({ kind: 'field', value: name });
        }
      }
    } else if (ch === '[') {
      i += 1;
      if (trimmed[i] === '*' && trimmed[i + 1] === ']') {
        out.push({ kind: 'wildcard', value: '*' });
        i += 2;
      } else if (trimmed[i] === "'" || trimmed[i] === '"') {
        const quote = trimmed[i];
        i += 1;
        let buf = '';
        while (i < trimmed.length && trimmed[i] !== quote) {
          if (trimmed[i] === '\\' && i + 1 < trimmed.length) {
            i += 1;
          }
          buf += trimmed[i] ?? '';
          i += 1;
        }
        if (trimmed[i] === quote) i += 1;
        if (trimmed[i] === ']') i += 1;
        out.push({ kind: 'field', value: buf });
      } else {
        const start = i;
        while (i < trimmed.length && trimmed[i] !== ']') i += 1;
        const raw = trimmed.slice(start, i).trim();
        if (trimmed[i] === ']') i += 1;
        if (/^\d+$/.test(raw)) {
          out.push({ kind: 'index', value: raw });
        } else if (raw === '*') {
          out.push({ kind: 'wildcard', value: '*' });
        } else if (raw) {
          out.push({ kind: 'field', value: raw });
        }
      }
    } else {
      i += 1;
    }
  }
  return out;
}

const CANONICAL_EXACT_JSONPATH_RE = /^\$(?:\.[A-Za-z0-9_-]+)+$/;

export interface ResolvedJsonPathRuleMatch {
  rule: PathRuleParam;
  ruleIndex: number;
  matchKind: 'direct' | 'inherited';
  sourcePattern: string;
}

interface CompiledExactRule {
  rule: PathRuleParam;
  ruleIndex: number;
  trimmedPath: string;
}

interface CompiledPatternRule {
  rule: PathRuleParam;
  ruleIndex: number;
  trimmedPath: string;
  segments: readonly ParsedSegment[];
  hasRecursive: boolean;
}

function hasRecursiveSegment(segments: readonly ParsedSegment[]): boolean {
  for (const seg of segments) {
    if (seg.kind === 'recursive_field' || seg.kind === 'recursive_wildcard') {
      return true;
    }
  }
  return false;
}

function matchJsonPathSegments(
  ruleSegs: readonly ParsedSegment[],
  targetSegs: readonly ParsedSegment[],
  hasRecursive = hasRecursiveSegment(ruleSegs),
): boolean {
  if (ruleSegs.length === 0 || targetSegs.length === 0) return false;

  if (!hasRecursive) {
    if (ruleSegs.length !== targetSegs.length) return false;
    for (let i = 0; i < ruleSegs.length; i += 1) {
      const r = ruleSegs[i]!;
      const t = targetSegs[i]!;
      if (r.kind === 'wildcard') continue;
      if (r.kind === 'index' && (t.kind === 'wildcard' || t.kind === 'index')) continue;
      if (r.kind === 'field' && t.kind === 'field' && r.value === t.value) continue;
      return false;
    }
    return true;
  }

  const stride = targetSegs.length + 1;
  // 0 = unvisited, 1 = false, 2 = true
  const memo = new Uint8Array((ruleSegs.length + 1) * stride);
  const matchFrom = (ri: number, ti: number): boolean => {
    const idx = ri * stride + ti;
    const cached = memo[idx]!;
    if (cached !== 0) return cached === 2;
    let result = false;
    if (ri === ruleSegs.length) {
      result = ti === targetSegs.length;
    } else {
      const r = ruleSegs[ri]!;
      if (r.kind === 'recursive_wildcard') {
        for (let nextTi = ti; nextTi <= targetSegs.length; nextTi += 1) {
          if (matchFrom(ri + 1, nextTi)) {
            result = true;
            break;
          }
        }
      } else if (r.kind === 'recursive_field') {
        for (let nextTi = ti; nextTi < targetSegs.length; nextTi += 1) {
          const t = targetSegs[nextTi]!;
          if (t.kind === 'field' && t.value === r.value && matchFrom(ri + 1, nextTi + 1)) {
            result = true;
            break;
          }
        }
      } else if (ti < targetSegs.length) {
        const t = targetSegs[ti]!;
        if (r.kind === 'wildcard') {
          result = matchFrom(ri + 1, ti + 1);
        } else if (r.kind === 'index' && (t.kind === 'wildcard' || t.kind === 'index')) {
          result = matchFrom(ri + 1, ti + 1);
        } else if (r.kind === 'field' && t.kind === 'field' && r.value === t.value) {
          result = matchFrom(ri + 1, ti + 1);
        }
      }
    }
    memo[idx] = result ? 2 : 1;
    return result;
  };
  return matchFrom(0, 0);
}

/**
 * Pre-compile ordered `PathRuleParam` entries into an exact-path map plus pre-parsed pattern rules.
 * Exact trimmed path matches take precedence over ordered wildcard or recursive-descent matches.
 */
export function compileJsonPathRuleMatcher(rules: readonly PathRuleParam[]): {
  findMatchingRule: (normalizedTargetPath: string) => PathRuleParam | undefined;
  resolveRule: (normalizedTargetPath: string) => ResolvedJsonPathRuleMatch | undefined;
} {
  const exactByPath = new Map<string, CompiledExactRule>();
  const patternRules: CompiledPatternRule[] = [];

  for (let ruleIndex = 0; ruleIndex < rules.length; ruleIndex += 1) {
    const rule = rules[ruleIndex]!;
    const trimmed = rule.path.trim();
    if (!trimmed) continue;
    if (!exactByPath.has(trimmed)) {
      exactByPath.set(trimmed, { rule, ruleIndex, trimmedPath: trimmed });
    }
    if (trimmed === '$' || CANONICAL_EXACT_JSONPATH_RE.test(trimmed)) {
      continue;
    }
    const segments = parseJsonPathSegments(trimmed);
    if (segments.length === 0) continue;
    patternRules.push({
      rule,
      ruleIndex,
      trimmedPath: trimmed,
      segments,
      hasRecursive: hasRecursiveSegment(segments),
    });
  }

  const resolveRule = (normalizedTargetPath: string): ResolvedJsonPathRuleMatch | undefined => {
    const exact = exactByPath.get(normalizedTargetPath);
    if (exact) {
      return {
        rule: exact.rule,
        ruleIndex: exact.ruleIndex,
        matchKind: 'direct',
        sourcePattern: exact.trimmedPath,
      };
    }
    if (patternRules.length === 0) return undefined;
    const targetSegs = parseJsonPathSegments(normalizedTargetPath);
    if (targetSegs.length === 0) return undefined;
    for (const compiled of patternRules) {
      if (matchJsonPathSegments(compiled.segments, targetSegs, compiled.hasRecursive)) {
        return {
          rule: compiled.rule,
          ruleIndex: compiled.ruleIndex,
          matchKind: 'inherited',
          sourcePattern: compiled.trimmedPath,
        };
      }
    }
    return undefined;
  };

  return {
    resolveRule,
    findMatchingRule(normalizedTargetPath: string): PathRuleParam | undefined {
      return resolveRule(normalizedTargetPath)?.rule;
    },
  };
}

/**
 * Determine whether a `PathRuleParam` matches a normalized JSONPath (such as `$.patient.ssn` or
 * `$.items[*].code`).
 *
 * @testOnly
 */
export function jsonPathRuleMatchesNormalizedPath(
  rulePath: string,
  normalizedTargetPath: string,
): boolean {
  const trimmedRule = rulePath.trim();
  if (!trimmedRule) return false;
  if (trimmedRule === normalizedTargetPath) return true;
  const ruleSegs = parseJsonPathSegments(trimmedRule);
  const targetSegs = parseJsonPathSegments(normalizedTargetPath);
  return matchJsonPathSegments(ruleSegs, targetSegs);
}

function stableHashHex(seed: string): string {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function scrambleString(input: string, preserveCase: boolean): string {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const digits = '0123456789';
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (ch >= 'a' && ch <= 'z') {
      out += letters[(ch.charCodeAt(0) - 97 + (i * 7 + 5)) % 26]!;
    } else if (ch >= 'A' && ch <= 'Z') {
      const next = letters[(ch.charCodeAt(0) - 65 + (i * 7 + 5)) % 26]!;
      out += preserveCase ? next.toUpperCase() : next;
    } else if (ch >= '0' && ch <= '9') {
      out += digits[(ch.charCodeAt(0) - 48 + (i * 3 + 7)) % 10]!;
    } else {
      out += ch;
    }
  }
  return out;
}

function applyLeafActionPreview(
  rawValue: unknown,
  path: string,
  action: ColumnAction,
  params: TransformParams | null | undefined,
): unknown {
  if (rawValue === null || rawValue === undefined) return rawValue;
  if (!isCompositeLeafActionSupported(action)) return rawValue;
  const text = typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue);

  switch (action) {
    case 'keep':
      return rawValue;
    case 'null':
      return null;
    case 'drop':
      return undefined;
    case 'redact': {
      const maskChar = (params?.mask_char ?? '*').slice(0, 1) || '*';
      const keepLast = Math.max(0, Math.min(text.length, params?.keep_last ?? 4));
      if (keepLast === 0) return maskChar.repeat(Math.min(text.length, 12));
      const suffix = text.slice(-keepLast);
      const prefixLen = Math.max(3, Math.min(text.length - keepLast, 8));
      return `${maskChar.repeat(prefixLen)}${suffix}`;
    }
    case 'character_scramble':
    case 'character_substitution':
      return scrambleString(text, params?.preserve_case ?? true);
    case 'tokenize':
      return `tok_${stableHashHex(`${path}:${text}`)}`;
    case 'date_shift': {
      const days = params?.max_days ?? 90;
      const isoMatch = /^(\d{4})-(\d{2}|\*\*)-(\d{2}|\*\*)/.exec(text);
      if (isoMatch) {
        const year = Number(isoMatch[1]);
        const shiftedMonth = String(((year + days) % 12) + 1).padStart(2, '0');
        const shiftedDay = String(((year + days * 3) % 28) + 1).padStart(2, '0');
        return `${year}-${shiftedMonth}-${shiftedDay}`;
      }
      return `1984-05-19`;
    }
    case 'generalize': {
      const mode = params?.mode ?? 'zip3';
      if (mode === 'zip3') {
        const digits = text.replace(/\D/g, '');
        return digits.length >= 3 ? `${digits.slice(0, 3)}**` : '***';
      }
      if (mode === 'year_only') {
        const year = /(\d{4})/.exec(text)?.[1];
        return year ? `${year}-01-01` : '1980-01-01';
      }
      return `${text.slice(0, 3)}***`;
    }
    case 'constant':
      return params?.value ?? 'REDACTED';
    case 'fake': {
      const kind = params?.kind ?? 'full_name';
      const samples: Record<string, string> = {
        full_name: 'Alex Morgan',
        first_name: 'Alex',
        last_name: 'Morgan',
        email: 'alex.morgan@example.invalid',
        phone: '555-019-2834',
        street_address: '742 Evergreen Terrace',
        city: 'Springfield',
        state: 'CA',
        zip: '94107',
        company: 'Northwind Health',
      };
      return samples[kind] ?? `fake_${kind}_${stableHashHex(text).slice(0, 4)}`;
    }
    case 'noise':
      return `[noised:${text}]`;
    case 'cast':
      return text;
    default:
      return `[${action}:${stableHashHex(text).slice(0, 6)}]`;
  }
}

/**
 * Evaluate ordered `json_mask` `path_rules` against a single leaf-masked sample JSON document
 * and return both the original masked sample and transformed output along with matched paths.
 */
export function evaluateJsonMaskPreview(
  originalDoc: unknown,
  rules: readonly PathRuleParam[],
): JsonMaskPreviewResult {
  const matchedPaths = new Set<string>();
  const transformedPaths = new Set<string>();
  const unsupportedRules: PathRuleParam[] = [];
  let steps = 0;

  const transformNode = (
    node: unknown,
    segs: readonly ParsedSegment[],
    segIdx: number,
    currentPath: string,
    rule: PathRuleParam,
    depth: number,
  ): unknown => {
    steps += 1;
    if (depth > MAX_PREVIEW_DEPTH || steps > MAX_PREVIEW_STEPS) {
      return node;
    }
    if (segIdx >= segs.length) {
      matchedPaths.add(currentPath);
      const next = applyLeafActionPreview(node, currentPath, rule.action, rule.transform_params);
      if (next !== node) {
        transformedPaths.add(currentPath);
      }
      return next;
    }

    const seg = segs[segIdx]!;
    if (seg.kind === 'recursive_field' || seg.kind === 'recursive_wildcard') {
      const walkRecursive = (current: unknown, currPath: string, currDepth: number): unknown => {
        steps += 1;
        if (currDepth > MAX_PREVIEW_DEPTH || steps > MAX_PREVIEW_STEPS) {
          return current;
        }
        if (Array.isArray(current)) {
          return current.map((item, idx) =>
            walkRecursive(item, `${currPath}[${idx}]`, currDepth + 1),
          );
        }
        if (current !== null && typeof current === 'object') {
          const obj = current as Record<string, unknown>;
          const copy: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(obj)) {
            if (isUnsafeObjectKey(k)) continue;
            const childPath = formatChildFieldPath(currPath, k);
            const matchesHere = seg.kind === 'recursive_wildcard' || seg.value === k;
            let nextVal = matchesHere
              ? transformNode(v, segs, segIdx + 1, childPath, rule, currDepth + 1)
              : v;
            if (nextVal !== undefined && nextVal !== null && typeof nextVal === 'object') {
              nextVal = walkRecursive(nextVal, childPath, currDepth + 1);
            }
            if (nextVal !== undefined) {
              copy[k] = nextVal;
            }
          }
          return copy;
        }
        return current;
      };
      return walkRecursive(node, currentPath, depth);
    }

    if (Array.isArray(node)) {
      if (seg.kind === 'wildcard' || seg.kind === 'index') {
        const targetIdx = seg.kind === 'index' ? Number.parseInt(seg.value, 10) : -1;
        return (node as unknown[])
          .map((item: unknown, idx): unknown =>
            seg.kind === 'wildcard' || idx === targetIdx
              ? transformNode(item, segs, segIdx + 1, `${currentPath}[${idx}]`, rule, depth + 1)
              : item,
          )
          .filter((item) => item !== undefined);
      }
      return node;
    }

    if (node !== null && typeof node === 'object') {
      const obj = node as Record<string, unknown>;
      const copy: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (!isUnsafeObjectKey(k)) {
          copy[k] = v;
        }
      }
      if (seg.kind === 'wildcard') {
        for (const [k, v] of Object.entries(obj)) {
          if (isUnsafeObjectKey(k)) continue;
          const childPath = formatChildFieldPath(currentPath, k);
          const nextVal = transformNode(v, segs, segIdx + 1, childPath, rule, depth + 1);
          if (nextVal === undefined) {
            delete copy[k];
          } else {
            copy[k] = nextVal;
          }
        }
      } else if (
        seg.kind === 'field' &&
        !isUnsafeObjectKey(seg.value) &&
        Object.hasOwn(obj, seg.value)
      ) {
        const childPath = formatChildFieldPath(currentPath, seg.value);
        const nextVal = transformNode(obj[seg.value], segs, segIdx + 1, childPath, rule, depth + 1);
        if (nextVal === undefined) {
          delete copy[seg.value];
        } else {
          copy[seg.value] = nextVal;
        }
      }
      return copy;
    }

    return node;
  };

  let transformed: unknown = originalDoc !== undefined ? structuredClone(originalDoc) : originalDoc;

  for (const rule of rules) {
    if (!isCompositeLeafActionSupported(rule.action)) {
      unsupportedRules.push(rule);
      continue;
    }
    if (steps > MAX_PREVIEW_STEPS) continue;
    const segs = parseJsonPathSegments(rule.path);
    if (segs.length === 0) continue;
    transformed = transformNode(transformed, segs, 0, '$', rule, 0);
  }

  return {
    original: originalDoc,
    transformed,
    matchedPaths,
    transformedPaths,
    unsupportedRules,
  };
}
