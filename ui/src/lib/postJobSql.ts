import { Parser } from 'node-sql-parser/build/postgresql';
import { format } from 'sql-formatter';

export type PostJobSqlDiagnosticSeverity = 'error' | 'warning';
export type PostJobSqlDiagnosticSource = 'safety' | 'syntax' | 'formatter';

export interface PostJobSqlDiagnostic {
  severity: PostJobSqlDiagnosticSeverity;
  source: PostJobSqlDiagnosticSource;
  message: string;
  /** 1-indexed line number in the SQL script. */
  line: number;
  /** 1-indexed column number in the SQL script. */
  column: number;
  /** 0-indexed character offset in the SQL script. */
  offset: number;
}

export interface PostJobSqlValidationResult {
  status: 'empty' | 'valid' | 'warning' | 'error';
  diagnostics: PostJobSqlDiagnostic[];
}

export interface BeautifyPostJobSqlResult {
  formatted: string;
  changed: boolean;
  error: PostJobSqlDiagnostic | null;
}

interface SqlHeadToken {
  kind: 'word' | 'paren_group' | 'other';
  word?: string;
  line: number;
  column: number;
  offset: number;
}

interface ParserErrorLocationPoint {
  offset?: number;
  line?: number;
  column?: number;
}

interface ParserErrorLike {
  message?: string;
  location?: {
    start?: ParserErrorLocationPoint;
  };
}

const MAX_HEAD_TOKENS = 6;
const sqlParser = new Parser();

/**
 * Converts a 1-indexed (line, column) position into a clamped 0-indexed character offset in `sql`.
 */
export function lineColumnToOffset(sql: string, line: number, column: number): number {
  const targetLine = Math.max(1, Math.floor(line));
  const targetColumn = Math.max(1, Math.floor(column));

  let currentLine = 1;
  let lineStart = 0;

  while (currentLine < targetLine && lineStart < sql.length) {
    const newlineIdx = sql.indexOf('\n', lineStart);
    if (newlineIdx === -1) {
      return sql.length;
    }
    lineStart = newlineIdx + 1;
    currentLine += 1;
  }

  const nextNewline = sql.indexOf('\n', lineStart);
  const lineEnd = nextNewline === -1 ? sql.length : nextNewline;
  const maxOffset = Math.max(lineStart, lineEnd);
  return Math.min(maxOffset, lineStart + (targetColumn - 1));
}

/**
 * Converts a 0-indexed character offset into 1-indexed (line, column) coordinates.
 */
function offsetToLineColumn(sql: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(sql.length, Math.floor(offset)));
  let line = 1;
  let lastNewline = -1;

  for (let i = 0; i < clamped; i += 1) {
    if (sql.charCodeAt(i) === 10) {
      line += 1;
      lastNewline = i;
    }
  }

  return {
    line,
    column: clamped - lastNewline,
  };
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function parseDollarQuoteTag(sql: string, start: number): { tagEnd: number; tag: string } | null {
  if (sql.charCodeAt(start) !== 36) return null; // '$'
  const len = sql.length;
  let idx = start + 1;
  if (idx >= len) return null;

  const first = sql.charCodeAt(idx);
  if (first === 36) {
    return { tagEnd: idx + 1, tag: '$$' };
  }
  if (!isAsciiAlpha(first) && first !== 95) {
    return null;
  }

  idx += 1;
  while (idx < len) {
    const ch = sql.charCodeAt(idx);
    if (ch === 36) {
      return { tagEnd: idx + 1, tag: sql.slice(start, idx + 1) };
    }
    if (isAsciiAlpha(ch) || isAsciiDigit(ch) || ch === 95) {
      idx += 1;
    } else {
      return null;
    }
  }

  return null;
}

/**
 * Mirrors `extract_sql_statement_heads` in `crates/unbak-core/src/sink.rs`: extracts up to 6
 * leading head tokens per top-level `;`-delimited SQL statement while skipping comments, quoted
 * literals/identifiers, and dollar-quoted strings.
 */
function extractSqlStatementHeads(sql: string): SqlHeadToken[][] {
  const len = sql.length;
  let pos = 0;
  let line = 1;
  let column = 1;
  let parenDepth = 0;
  const statements: SqlHeadToken[][] = [];
  let current: SqlHeadToken[] = [];

  const advance = (count = 1) => {
    for (let i = 0; i < count && pos < len; i += 1) {
      if (sql.charCodeAt(pos) === 10) {
        line += 1;
        column = 1;
      } else {
        column += 1;
      }
      pos += 1;
    }
  };

  while (pos < len) {
    const code = sql.charCodeAt(pos);

    if (isAsciiWhitespace(code)) {
      advance();
      continue;
    }

    // Line comment: -- ... \n
    if (code === 45 && sql.charCodeAt(pos + 1) === 45) {
      advance(2);
      while (pos < len) {
        const isNewline = sql.charCodeAt(pos) === 10;
        advance();
        if (isNewline) break;
      }
      continue;
    }

    // Nested block comment: /* ... */
    if (code === 47 && sql.charCodeAt(pos + 1) === 42) {
      advance(2);
      let depth = 1;
      while (pos < len && depth > 0) {
        if (sql.charCodeAt(pos) === 47 && sql.charCodeAt(pos + 1) === 42) {
          depth += 1;
          advance(2);
        } else if (sql.charCodeAt(pos) === 42 && sql.charCodeAt(pos + 1) === 47) {
          depth -= 1;
          advance(2);
        } else {
          advance();
        }
      }
      continue;
    }

    // Single-quoted string literal: '...' (with '' escaping)
    if (code === 39) {
      if (parenDepth === 0 && current.length < MAX_HEAD_TOKENS) {
        current.push({ kind: 'other', line, column, offset: pos });
      }
      advance();
      while (pos < len) {
        const ch = sql.charCodeAt(pos);
        advance();
        if (ch === 39) {
          if (sql.charCodeAt(pos) === 39) {
            advance();
          } else {
            break;
          }
        }
      }
      continue;
    }

    // Double-quoted identifier: "..." (with "" escaping)
    if (code === 34) {
      if (parenDepth === 0 && current.length < MAX_HEAD_TOKENS) {
        current.push({ kind: 'other', line, column, offset: pos });
      }
      advance();
      while (pos < len) {
        const ch = sql.charCodeAt(pos);
        advance();
        if (ch === 34) {
          if (sql.charCodeAt(pos) === 34) {
            advance();
          } else {
            break;
          }
        }
      }
      continue;
    }

    // Dollar-quoted string: $tag$...$tag$ or $$...$$
    if (code === 36) {
      const tagMatch = parseDollarQuoteTag(sql, pos);
      if (tagMatch) {
        if (parenDepth === 0 && current.length < MAX_HEAD_TOKENS) {
          current.push({ kind: 'other', line, column, offset: pos });
        }
        advance(tagMatch.tagEnd - pos);
        const endIdx = sql.indexOf(tagMatch.tag, pos);
        if (endIdx === -1) {
          advance(len - pos);
        } else {
          advance(endIdx + tagMatch.tag.length - pos);
        }
        continue;
      }
    }

    // Top-level statement delimiter
    if (code === 59 && parenDepth === 0) {
      if (current.length > 0) {
        statements.push(current);
        current = [];
      }
      advance();
      continue;
    }

    // Parentheses
    if (code === 40) {
      if (parenDepth === 0 && current.length < MAX_HEAD_TOKENS) {
        current.push({ kind: 'paren_group', line, column, offset: pos });
      }
      parenDepth += 1;
      advance();
      continue;
    }
    if (code === 41) {
      parenDepth = Math.max(0, parenDepth - 1);
      advance();
      continue;
    }

    // Unquoted ASCII word / keyword
    if (isAsciiAlpha(code) || code === 95) {
      const startOffset = pos;
      const startLine = line;
      const startColumn = column;
      advance();
      while (pos < len) {
        const ch = sql.charCodeAt(pos);
        if (isAsciiAlpha(ch) || isAsciiDigit(ch) || ch === 95) {
          advance();
        } else {
          break;
        }
      }
      if (parenDepth === 0 && current.length < MAX_HEAD_TOKENS) {
        current.push({
          kind: 'word',
          word: sql.slice(startOffset, pos).toUpperCase(),
          line: startLine,
          column: startColumn,
          offset: startOffset,
        });
      }
      continue;
    }

    if (parenDepth === 0 && current.length < MAX_HEAD_TOKENS) {
      current.push({ kind: 'other', line, column, offset: pos });
    }
    advance();
  }

  if (current.length > 0) {
    statements.push(current);
  }

  return statements;
}

/**
 * Mirrors `validate_statement_head` in `crates/unbak-core/src/sink.rs`.
 */
function checkStatementHeadSafety(tokens: readonly SqlHeadToken[]): PostJobSqlDiagnostic | null {
  let idx = 0;

  if (tokens[idx]?.kind === 'word' && tokens[idx]?.word === 'EXPLAIN') {
    idx += 1;
    while (idx < tokens.length) {
      const token = tokens[idx];
      if ((token?.kind === 'word' && token.word === 'ANALYZE') || token?.kind === 'paren_group') {
        idx += 1;
      } else {
        break;
      }
    }
  }

  const firstToken = tokens[idx];
  if (!firstToken || firstToken.kind !== 'word' || !firstToken.word) {
    return null;
  }

  const secondToken = tokens[idx + 1];
  const secondWord = secondToken?.kind === 'word' ? secondToken.word : undefined;

  let disallowed: string | null = null;
  switch (firstToken.word) {
    case 'ATTACH':
    case 'COPY':
    case 'INSTALL':
    case 'LOAD':
    case 'SET':
    case 'RESET':
    case 'PRAGMA':
      disallowed = firstToken.word;
      break;
    case 'FORCE':
      if (secondWord === 'INSTALL') {
        disallowed = 'FORCE INSTALL';
      }
      break;
    case 'EXPORT':
      if (secondWord === 'DATABASE') {
        disallowed = 'EXPORT DATABASE';
      }
      break;
    case 'IMPORT':
      if (secondWord === 'DATABASE') {
        disallowed = 'IMPORT DATABASE';
      }
      break;
    default:
      break;
  }

  if (!disallowed) {
    return null;
  }

  return {
    severity: 'error',
    source: 'safety',
    message: `Disallowed SQL statement \`${disallowed}\` in post-commit SQL.`,
    line: firstToken.line,
    column: firstToken.column,
    offset: firstToken.offset,
  };
}

function collectSafetyDiagnostics(
  sql: string,
  statementHeads: readonly (readonly SqlHeadToken[])[],
): PostJobSqlDiagnostic[] {
  const diagnostics: PostJobSqlDiagnostic[] = [];

  // NUL bytes
  const nulIndex = sql.indexOf('\0');
  if (nulIndex !== -1) {
    const { line, column } = offsetToLineColumn(sql, nulIndex);
    diagnostics.push({
      severity: 'error',
      source: 'safety',
      message: 'Post-commit SQL script must not contain NUL bytes.',
      line,
      column,
      offset: nulIndex,
    });
  }

  // CLI dot-commands (lines beginning with '.' after optional whitespace or BOM)
  let lineStart = 0;
  let lineNumber = 1;
  while (lineStart <= sql.length) {
    const newlineIdx = sql.indexOf('\n', lineStart);
    const lineEnd = newlineIdx === -1 ? sql.length : newlineIdx;
    const rawLine = sql.slice(lineStart, lineEnd);
    const trimmedMatch = /^[\s\uFEFF]*/.exec(rawLine);
    const leadingLen = trimmedMatch ? trimmedMatch[0].length : 0;
    if (rawLine[leadingLen] === '.') {
      diagnostics.push({
        severity: 'error',
        source: 'safety',
        message: "CLI dot-commands (lines beginning with '.') are not allowed in post-commit SQL.",
        line: lineNumber,
        column: leadingLen + 1,
        offset: lineStart + leadingLen,
      });
    }
    if (newlineIdx === -1) break;
    lineStart = newlineIdx + 1;
    lineNumber += 1;
  }

  for (const tokens of statementHeads) {
    const violation = checkStatementHeadSafety(tokens);
    if (violation) {
      diagnostics.push(violation);
    }
  }

  return diagnostics;
}

function sanitizeDiagnosticMessage(raw: string, fallback: string): string {
  const firstLine = raw
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (!firstLine) return fallback;
  return firstLine.length > 220 ? `${firstLine.slice(0, 217)}...` : firstLine;
}

function parseSqlSyntaxDiagnostic(sql: string): PostJobSqlDiagnostic | null {
  try {
    sqlParser.astify(sql, { database: 'PostgreSQL' });
    return null;
  } catch (err: unknown) {
    const parserErr = err as ParserErrorLike;
    const start = parserErr?.location?.start;
    const line =
      typeof start?.line === 'number' && Number.isFinite(start.line) && start.line >= 1
        ? start.line
        : 1;
    const column =
      typeof start?.column === 'number' && Number.isFinite(start.column) && start.column >= 1
        ? start.column
        : 1;
    const offset =
      typeof start?.offset === 'number' && Number.isFinite(start.offset) && start.offset >= 0
        ? Math.min(sql.length, start.offset)
        : lineColumnToOffset(sql, line, column);
    const rawMessage =
      typeof parserErr?.message === 'string'
        ? parserErr.message
        : err instanceof Error
          ? err.message
          : '';
    return {
      severity: 'warning',
      source: 'syntax',
      message: sanitizeDiagnosticMessage(rawMessage, 'Unable to parse SQL syntax.'),
      line,
      column,
      offset,
    };
  }
}

/**
 * Validates post-job SQL against backend safety blocklist rules (`crates/unbak-core/src/sink.rs`)
 * and checks SQL grammar using `node-sql-parser`.
 *
 * Syntax diagnostics are returned as non-blocking warnings so destination-specific dialects
 * (ClickHouse, DuckDB/Iceberg) can still be saved.
 */
export function validatePostJobSql(sql: string): PostJobSqlValidationResult {
  if (!sql.trim()) {
    return { status: 'empty', diagnostics: [] };
  }

  const statementHeads = extractSqlStatementHeads(sql);
  const diagnostics = collectSafetyDiagnostics(sql, statementHeads);

  if (statementHeads.length > 0) {
    const syntaxDiagnostic = parseSqlSyntaxDiagnostic(sql);
    if (syntaxDiagnostic) {
      diagnostics.push(syntaxDiagnostic);
    }
  }

  diagnostics.sort((a, b) => a.line - b.line || a.column - b.column);

  const hasError = diagnostics.some((item) => item.severity === 'error');
  const hasWarning = diagnostics.some((item) => item.severity === 'warning');

  return {
    status: hasError ? 'error' : hasWarning ? 'warning' : 'valid',
    diagnostics,
  };
}

/**
 * Formats post-job SQL with consistent indentation and uppercase keywords.
 * When malformed SQL blocks formatting, returns the original script unchanged along with an
 * error diagnostic containing the best-effort line and column location.
 */
export function beautifyPostJobSql(sql: string): BeautifyPostJobSqlResult {
  if (!sql.trim()) {
    return { formatted: sql, changed: false, error: null };
  }

  try {
    const formatted = format(sql, {
      language: 'postgresql',
      keywordCase: 'upper',
      tabWidth: 2,
    });
    return {
      formatted,
      changed: formatted !== sql,
      error: null,
    };
  } catch (err: unknown) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    const locationMatch = /at line (\d+) column (\d+)/i.exec(rawMessage);
    const line = locationMatch ? Number.parseInt(locationMatch[1] ?? '1', 10) : 1;
    const column = locationMatch ? Number.parseInt(locationMatch[2] ?? '1', 10) : 1;
    const offset = lineColumnToOffset(sql, line, column);
    return {
      formatted: sql,
      changed: false,
      error: {
        severity: 'warning',
        source: 'formatter',
        message: sanitizeDiagnosticMessage(rawMessage, 'Unable to format malformed SQL.'),
        line,
        column,
        offset,
      },
    };
  }
}
