/**
 * Safe recursive-descent RowPredicate validator matching `crates/unbak-policy/src/predicate.rs`.
 *
 * Supports `=`, `!=`, `<>`, `<`, `<=`, `>`, `>=`, `AND`, `OR`, `NOT`, `IS NULL`,
 * `IS NOT NULL`, `IN (...)`, `NOT IN (...)`, and `RLIKE 'regex'` over unquoted or
 * double-quoted column identifiers and scalar literals (single-quoted strings, i64/f64 numbers,
 * TRUE/FALSE).
 *
 * Note on `RLIKE`: server-side evaluation uses Rust's finite-automaton `regex` crate (ReDoS-safe,
 * no look-around or backreferences, supports inline flags such as `(?i)`). Client-side validation
 * rejects unsupported look-around/backreference constructs and normalizes Rust inline flags before
 * syntax-checking with `RegExp`; final regex compilation and size-limit enforcement remain
 * authoritative on the server.
 */

const MAX_PREDICATE_BYTES = 64 * 1024;
const MAX_PREDICATE_TOKENS = 1024;
const MAX_PREDICATE_DEPTH = 64;
const I64_MIN = -9223372036854775808n;
const I64_MAX = 9223372036854775807n;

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

function isAsciiWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function isAsciiDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function readQuoted(
  input: string,
  start: number,
  quote: "'" | '"',
): { ok: true; value: string; nextIndex: number } | { ok: false; error: string } {
  const len = input.length;
  let i = start + 1;
  let val = '';
  while (i < len) {
    if (input[i] === quote) {
      if (input[i + 1] === quote) {
        val += quote;
        i += 2;
        continue;
      }
      return { ok: true, value: val, nextIndex: i + 1 };
    }
    val += input[i]!;
    i += 1;
  }
  return {
    ok: false,
    error: quote === "'" ? 'Unterminated string literal.' : 'Unterminated quoted identifier.',
  };
}

function validateRlikePattern(pattern: string): string | null {
  // Scan outside character classes for JS-only constructs rejected by Rust's `regex` crate
  // (look-around assertions and numeric backreferences), while translating Rust inline flag
  // directives like `(?i)` / `(?i:...)` so `new RegExp` can validate the remaining syntax.
  let inCharClass = false;
  let normalized = '';
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next === undefined) {
        return `Invalid RLIKE regular expression "${pattern}".`;
      }
      if (!inCharClass && next >= '1' && next <= '9') {
        return 'RLIKE regular expressions do not support backreferences.';
      }
      normalized += ch + next;
      i += 2;
      continue;
    }

    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
      }
      normalized += ch;
      i += 1;
      continue;
    }

    if (ch === '[') {
      inCharClass = true;
      normalized += ch;
      i += 1;
      continue;
    }

    if (ch === '(' && pattern[i + 1] === '?') {
      const rest = pattern.slice(i + 2);
      if (
        rest.startsWith('=') ||
        rest.startsWith('!') ||
        rest.startsWith('<=') ||
        rest.startsWith('<!')
      ) {
        return 'RLIKE regular expressions do not support look-around assertions.';
      }
      const flagMatch = /^([imsuxR-]+)([:)])/.exec(rest);
      if (flagMatch) {
        const closing = flagMatch[2];
        i += 2 + flagMatch[0].length;
        if (closing === ':') {
          normalized += '(?:';
        }
        continue;
      }
    }

    normalized += ch;
    i += 1;
  }

  try {
    new RegExp(normalized);
  } catch {
    return `Invalid RLIKE regular expression "${pattern}".`;
  }
  return null;
}

function tokenize(input: string): { ok: true; tokens: Token[] } | { ok: false; error: string } {
  if (new TextEncoder().encode(input).byteLength > MAX_PREDICATE_BYTES) {
    return { ok: false, error: 'Predicate exceeds maximum length (64 KiB).' };
  }

  const tokens: Token[] = [];
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i]!;
    if (isAsciiWhitespace(ch)) {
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
      const quoted = readQuoted(input, i, "'");
      if (!quoted.ok) return quoted;
      tokens.push({ kind: 'string', value: quoted.value });
      i = quoted.nextIndex;
      continue;
    }

    // Double-quoted column identifier (supports "" escaping).
    if (ch === '"') {
      const quoted = readQuoted(input, i, '"');
      if (!quoted.ok) return quoted;
      if (quoted.value.length === 0) {
        return { ok: false, error: 'Empty quoted column identifier.' };
      }
      tokens.push({ kind: 'ident', value: quoted.value });
      i = quoted.nextIndex;
      continue;
    }

    // Signed or unsigned numeric literal (i64 or finite f64).
    if (ch === '-' || isAsciiDigit(ch)) {
      const start = i;
      if (ch === '-') i += 1;
      const digitsStart = i;
      while (i < len && isAsciiDigit(input[i]!)) i += 1;
      if (i === digitsStart) {
        return { ok: false, error: `Expected digits after "-" at position ${start + 1}.` };
      }
      let isFloat = false;
      if (i < len && input[i] === '.') {
        isFloat = true;
        i += 1;
        const fracStart = i;
        while (i < len && isAsciiDigit(input[i]!)) i += 1;
        if (i === fracStart) {
          return {
            ok: false,
            error: `Expected fractional digits after "." at position ${start + 1}.`,
          };
        }
      }
      const rawNum = input.slice(start, i);
      if (isFloat) {
        if (!Number.isFinite(Number(rawNum))) {
          return { ok: false, error: `Invalid floating-point literal "${rawNum}".` };
        }
      } else {
        const parsed = BigInt(rawNum);
        if (parsed < I64_MIN || parsed > I64_MAX) {
          return {
            ok: false,
            error: `Integer literal "${rawNum}" exceeds 64-bit signed integer range.`,
          };
        }
      }
      tokens.push({ kind: 'number', value: rawNum });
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
  readonly columns = new Set<string>();

  constructor(private readonly tokens: readonly Token[]) {}

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private next(): Token | undefined {
    const tok = this.tokens[this.pos];
    if (tok) this.pos += 1;
    return tok;
  }

  private static checkDepth(depth: number): string | null {
    if (depth > MAX_PREDICATE_DEPTH) {
      return `Predicate nesting exceeds maximum depth (${MAX_PREDICATE_DEPTH}).`;
    }
    return null;
  }

  parse(): string | null {
    if (this.tokens.length === 0) {
      return 'Predicate must not be empty.';
    }
    const err = this.parseOr(0);
    if (err) return err;
    const leftover = this.peek();
    if (leftover) {
      return `Unexpected token "${leftover.value}".`;
    }
    return null;
  }

  private parseOr(depth: number): string | null {
    const depthErr = PredicateParser.checkDepth(depth);
    if (depthErr) return depthErr;
    const err = this.parseAnd(depth + 1);
    if (err) return err;
    while (this.peek()?.kind === 'or') {
      this.next();
      const rhsErr = this.parseAnd(depth + 1);
      if (rhsErr) return rhsErr;
    }
    return null;
  }

  private parseAnd(depth: number): string | null {
    const depthErr = PredicateParser.checkDepth(depth);
    if (depthErr) return depthErr;
    const err = this.parseNot(depth + 1);
    if (err) return err;
    while (this.peek()?.kind === 'and') {
      this.next();
      const rhsErr = this.parseNot(depth + 1);
      if (rhsErr) return rhsErr;
    }
    return null;
  }

  private parseNot(depth: number): string | null {
    const depthErr = PredicateParser.checkDepth(depth);
    if (depthErr) return depthErr;
    if (this.peek()?.kind === 'not') {
      this.next();
      return this.parseNot(depth + 1);
    }
    return this.parsePrimary(depth + 1);
  }

  private parsePrimary(depth: number): string | null {
    const depthErr = PredicateParser.checkDepth(depth);
    if (depthErr) return depthErr;
    const tok = this.peek();
    if (!tok) {
      return 'Unexpected end of predicate.';
    }
    if (tok.kind === 'lparen') {
      this.next();
      const err = this.parseOr(depth + 1);
      if (err) return err;
      if (this.peek()?.kind !== 'rparen') {
        return 'Missing closing parenthesis ")".';
      }
      this.next();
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
      return validateRlikePattern(pat.value);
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
  const tokenized = tokenize(raw);
  if (!tokenized.ok) {
    return tokenized;
  }
  if (tokenized.tokens.length === 0) {
    return { ok: false, error: 'Predicate must not be empty.' };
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
