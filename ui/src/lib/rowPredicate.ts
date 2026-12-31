/**
 * Safe recursive-descent RowPredicate validator matching `crates/unbak-policy/src/predicate.rs`.
 *
 * Supports `=`, `!=`, `<>`, `<`, `<=`, `>`, `>=`, `AND`, `OR`, `NOT`, `IS NULL`,
 * `IS NOT NULL`, `IN (...)`, `NOT IN (...)`, and `RLIKE 'regex'` over column identifiers
 * and scalar literals (single-quoted strings, numbers, TRUE/FALSE).
 */

const MAX_PREDICATE_BYTES = 64 * 1024;
const MAX_PREDICATE_TOKENS = 1024;
const MAX_PREDICATE_DEPTH = 64;

type TokenKind =
  | 'ident'
  | 'string'
  | 'number'
  | 'bool'
  | 'op'
  | 'lparen'
  | 'rparen'
  | 'comma'
  | 'and'
  | 'or'
  | 'not'
  | 'is'
  | 'null'
  | 'in'
  | 'rlike';

interface Token {
  kind: TokenKind;
  value: string;
}

export type RowPredicateValidationResult =
  { ok: true; referencedColumns: string[] } | { ok: false; error: string };

const KEYWORDS: Readonly<Record<string, TokenKind>> = {
  AND: 'and',
  OR: 'or',
  NOT: 'not',
  IS: 'is',
  NULL: 'null',
  IN: 'in',
  RLIKE: 'rlike',
  TRUE: 'bool',
  FALSE: 'bool',
};

function tokenize(input: string): { ok: true; tokens: Token[] } | { ok: false; error: string } {
  if (new TextEncoder().encode(input).byteLength > MAX_PREDICATE_BYTES) {
    return { ok: false, error: 'Predicate exceeds maximum length (64 KiB).' };
  }

  const tokens: Token[] = [];
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    if (tokens.length >= MAX_PREDICATE_TOKENS) {
      return { ok: false, error: 'Predicate exceeds maximum token limit.' };
    }

    if (ch === '(') {
      tokens.push({ kind: 'lparen', value: '(' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', value: ')' });
      i += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma', value: ',' });
      i += 1;
      continue;
    }

    // Two-character comparison operators.
    const two = input.slice(i, i + 2);
    if (two === '!=' || two === '<>' || two === '<=' || two === '>=') {
      tokens.push({ kind: 'op', value: two });
      i += 2;
      continue;
    }
    if (ch === '=' || ch === '<' || ch === '>') {
      tokens.push({ kind: 'op', value: ch });
      i += 1;
      continue;
    }

    // Single-quoted string literal (supports '' escaping).
    if (ch === "'") {
      i += 1;
      let val = '';
      let closed = false;
      while (i < len) {
        if (input[i] === "'") {
          if (input[i + 1] === "'") {
            val += "'";
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        val += input[i]!;
        i += 1;
      }
      if (!closed) {
        return { ok: false, error: 'Unterminated string literal.' };
      }
      tokens.push({ kind: 'string', value: val });
      continue;
    }

    // Signed or unsigned numeric literal.
    if (/[0-9]/.test(ch) || (ch === '-' && i + 1 < len && /[0-9]/.test(input[i + 1]!))) {
      const start = i;
      if (ch === '-') i += 1;
      while (i < len && /[0-9]/.test(input[i]!)) i += 1;
      if (i < len && input[i] === '.' && i + 1 < len && /[0-9]/.test(input[i + 1]!)) {
        i += 1;
        while (i < len && /[0-9]/.test(input[i]!)) i += 1;
      }
      tokens.push({ kind: 'number', value: input.slice(start, i) });
      continue;
    }

    // Identifier or SQL keyword.
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_]/.test(input[i]!)) i += 1;
      const word = input.slice(start, i);
      const kw = KEYWORDS[word.toUpperCase()];
      if (kw) {
        tokens.push({ kind: kw, value: word });
      } else {
        tokens.push({ kind: 'ident', value: word });
      }
      continue;
    }

    return { ok: false, error: `Unexpected character "${ch}" at position ${i + 1}.` };
  }

  return { ok: true, tokens };
}

class PredicateParser {
  private pos = 0;
  private depth = 0;
  readonly columns = new Set<string>();
  readonly rlikePatterns: string[] = [];

  constructor(private readonly tokens: readonly Token[]) {}

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private next(): Token | undefined {
    const tok = this.tokens[this.pos];
    if (tok) this.pos += 1;
    return tok;
  }

  parse(): string | null {
    if (this.tokens.length === 0) {
      return 'Predicate must not be empty.';
    }
    const err = this.parseOr();
    if (err) return err;
    const leftover = this.peek();
    if (leftover) {
      return `Unexpected token "${leftover.value}".`;
    }
    return null;
  }

  private parseOr(): string | null {
    const err = this.parseAnd();
    if (err) return err;
    while (this.peek()?.kind === 'or') {
      this.next();
      const rhsErr = this.parseAnd();
      if (rhsErr) return rhsErr;
    }
    return null;
  }

  private parseAnd(): string | null {
    const err = this.parseNot();
    if (err) return err;
    while (this.peek()?.kind === 'and') {
      this.next();
      const rhsErr = this.parseNot();
      if (rhsErr) return rhsErr;
    }
    return null;
  }

  private parseNot(): string | null {
    if (this.peek()?.kind === 'not') {
      this.depth += 1;
      if (this.depth > MAX_PREDICATE_DEPTH) {
        return 'Predicate nesting exceeds maximum depth.';
      }
      this.next();
      const err = this.parseNot();
      this.depth -= 1;
      return err;
    }
    return this.parsePrimary();
  }

  private parsePrimary(): string | null {
    const tok = this.peek();
    if (!tok) {
      return 'Unexpected end of predicate.';
    }
    if (tok.kind === 'lparen') {
      this.depth += 1;
      if (this.depth > MAX_PREDICATE_DEPTH) {
        return 'Predicate nesting exceeds maximum depth.';
      }
      this.next();
      const err = this.parseOr();
      if (err) return err;
      if (this.peek()?.kind !== 'rparen') {
        return 'Missing closing parenthesis ")".';
      }
      this.next();
      this.depth -= 1;
      return null;
    }
    return this.parseComparison();
  }

  private parseComparison(): string | null {
    const colTok = this.next();
    if (!colTok || colTok.kind !== 'ident') {
      return `Expected column name, found ${colTok ? `"${colTok.value}"` : 'end of expression'}.`;
    }
    this.columns.add(colTok.value);

    const nextTok = this.peek();
    if (!nextTok) {
      return `Expected operator after column "${colTok.value}".`;
    }

    if (nextTok.kind === 'is') {
      this.next();
      if (this.peek()?.kind === 'not') {
        this.next();
      }
      if (this.peek()?.kind !== 'null') {
        return `Expected NULL after IS for column "${colTok.value}".`;
      }
      this.next();
      return null;
    }

    if (nextTok.kind === 'not') {
      this.next();
      if (this.peek()?.kind !== 'in') {
        return `Expected IN after NOT for column "${colTok.value}".`;
      }
      this.next();
      return this.parseInList(colTok.value);
    }

    if (nextTok.kind === 'in') {
      this.next();
      return this.parseInList(colTok.value);
    }

    if (nextTok.kind === 'rlike') {
      this.next();
      const pat = this.next();
      if (!pat || pat.kind !== 'string') {
        return `RLIKE on "${colTok.value}" requires a single-quoted regex string literal.`;
      }
      // Authoritative Rust regex compilation (including inline flags like (?i),
      // lookaround rejection, and MAX_RLIKE_REGEX_BYTES) is performed by the server.
      this.rlikePatterns.push(pat.value);
      return null;
    }

    if (nextTok.kind === 'op') {
      this.next();
      return this.parseLiteral(colTok.value);
    }

    return `Expected comparison operator after "${colTok.value}", found "${nextTok.value}".`;
  }

  private parseInList(colName: string): string | null {
    if (this.peek()?.kind !== 'lparen') {
      return `Expected "(" after IN for column "${colName}".`;
    }
    this.next();
    const firstErr = this.parseLiteral(colName);
    if (firstErr) return firstErr;
    while (this.peek()?.kind === 'comma') {
      this.next();
      const itemErr = this.parseLiteral(colName);
      if (itemErr) return itemErr;
    }
    if (this.peek()?.kind !== 'rparen') {
      return `Expected ")" to close IN list for column "${colName}".`;
    }
    this.next();
    return null;
  }

  private parseLiteral(colName: string): string | null {
    const tok = this.next();
    if (!tok || (tok.kind !== 'string' && tok.kind !== 'number' && tok.kind !== 'bool')) {
      return `Expected literal value for column "${colName}", found ${tok ? `"${tok.value}"` : 'end of expression'}.`;
    }
    return null;
  }
}

/**
 * Parse and validate a `RowPredicate` expression, optionally verifying every referenced column
 * exists in `availableColumns`.
 */
export function validateRowPredicate(
  raw: string,
  availableColumns?: readonly string[] | ReadonlySet<string>,
  tableName?: string,
): RowPredicateValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Predicate must not be empty.' };
  }

  const tokenized = tokenize(trimmed);
  if (!tokenized.ok) {
    return tokenized;
  }

  const parser = new PredicateParser(tokenized.tokens);
  const parseError = parser.parse();
  if (parseError) {
    return { ok: false, error: parseError };
  }

  const referencedColumns = [...parser.columns];
  if (availableColumns) {
    const allowed = availableColumns instanceof Set ? availableColumns : new Set(availableColumns);
    const unknown = referencedColumns.filter((col) => !allowed.has(col));
    if (unknown.length > 0) {
      const target = tableName ? ` in ${tableName}` : '';
      return {
        ok: false,
        error:
          unknown.length === 1
            ? `Unknown column "${unknown[0]}"${target}.`
            : `Unknown columns ${unknown.map((c) => `"${c}"`).join(', ')}${target}.`,
      };
    }
  }

  return { ok: true, referencedColumns };
}

/**
 * Return `true` when `raw` contains an `RLIKE` operator token outside string literals.
 */
export function predicateContainsRlike(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const tokenized = tokenize(trimmed);
  if (!tokenized.ok) return false;
  return tokenized.tokens.some((tok) => tok.kind === 'rlike');
}

/**
 * Extract all `RLIKE` regex pattern string literals from a syntactically valid predicate.
 */
export function extractRlikePatterns(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const tokenized = tokenize(trimmed);
  if (!tokenized.ok) return [];
  const parser = new PredicateParser(tokenized.tokens);
  if (parser.parse()) return [];
  return [...parser.rlikePatterns];
}
