export type PostJobSqlDialect = 'default' | 'clickhouse';

export interface PostJobSqlValidationOptions {
  dialect?: PostJobSqlDialect;
  /**
   * Configured ClickHouse database on the sink.
   * - `string`: enforces that any `db.object` reference targets this database.
   * - `null`: rejects database-qualified references (matches `allowed_database = None` in backend).
   * - `undefined`: skips cross-database check when the sink database is unknown.
   */
  allowedDatabase?: string | null;
}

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

interface Position {
  line: number;
  column: number;
  offset: number;
}

interface SqlHeadToken extends Position {
  kind: 'word' | 'paren_group' | 'other';
  word?: string;
}

type ClickHouseTokenKind =
  'word' | 'quoted_ident' | 'string_literal' | 'number' | 'dot' | 'lparen' | 'rparen' | 'punct';

interface ClickHouseToken extends Position {
  kind: ClickHouseTokenKind;
  value: string;
}

type FormatTokenKind =
  | 'word'
  | 'number'
  | 'quoted'
  | 'line_comment'
  | 'block_comment'
  | 'lparen'
  | 'rparen'
  | 'comma'
  | 'semicolon'
  | 'dot'
  | 'double_colon'
  | 'operator';

interface FormatToken {
  kind: FormatTokenKind;
  text: string;
  upper?: string;
}

const MAX_HEAD_TOKENS = 6;
const MAX_IDENT_BYTES = 255;
const STRICT_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * ClickHouse external and side-effecting table functions that must never be invoked from
 * post-commit SQL scripts (mirrors `BLOCKED_TABLE_FUNCTIONS` in
 * `crates/unbak-core/src/post_commit_sql.rs`).
 */
const BLOCKED_CLICKHOUSE_TABLE_FUNCTIONS = new Set([
  'url',
  's3',
  's3cluster',
  'remote',
  'remotesecure',
  'file',
  'filecluster',
  'hdfs',
  'hdfscluster',
  'jdbc',
  'odbc',
  'mysql',
  'postgresql',
  'input',
  'cluster',
  'clusterallreplicas',
  'azureblobstorage',
  'azureblobstoragecluster',
  'gcs',
  'oss',
  'cosn',
  'deltalake',
  'iceberg',
  'icebergs3',
  'hudi',
  'sqlite',
  'mongodb',
  'redis',
  'executable',
]);

const SQL_KEYWORDS = new Set([
  'ADD',
  'ALL',
  'ALTER',
  'ANALYZE',
  'AND',
  'AS',
  'ASC',
  'BEGIN',
  'BETWEEN',
  'BY',
  'CALL',
  'CASCADE',
  'CASE',
  'CAST',
  'CHECK',
  'COLUMN',
  'COMMIT',
  'CONCURRENTLY',
  'CONSTRAINT',
  'CREATE',
  'CROSS',
  'CURRENT_DATE',
  'CURRENT_TIMESTAMP',
  'DATABASE',
  'DEDUPLICATE',
  'DEFAULT',
  'DELETE',
  'DESC',
  'DICTIONARIES',
  'DICTIONARY',
  'DISTINCT',
  'DO',
  'DROP',
  'ELSE',
  'END',
  'EXCEPT',
  'EXISTS',
  'EXPLAIN',
  'FALSE',
  'FETCH',
  'FINAL',
  'FIRST',
  'FOR',
  'FOREIGN',
  'FROM',
  'FULL',
  'GRANT',
  'GROUP',
  'HAVING',
  'IF',
  'ILIKE',
  'IN',
  'INDEX',
  'INNER',
  'INSERT',
  'INTERSECT',
  'INTO',
  'IS',
  'JOIN',
  'KEY',
  'LEFT',
  'LIKE',
  'LIMIT',
  'MATCHED',
  'MATERIALIZED',
  'MERGE',
  'NEXT',
  'NO',
  'NOT',
  'NULL',
  'OFFSET',
  'ON',
  'ONLY',
  'OPTIMIZE',
  'OR',
  'ORDER',
  'OUTER',
  'OVER',
  'PARTITION',
  'PRIMARY',
  'REFERENCES',
  'REFRESH',
  'RELOAD',
  'REPLACE',
  'RESTRICT',
  'RETURNING',
  'REVOKE',
  'RIGHT',
  'ROLLBACK',
  'ROWS',
  'SELECT',
  'SET',
  'SYSTEM',
  'TABLE',
  'TEMP',
  'TEMPORARY',
  'THEN',
  'TO',
  'TRUE',
  'TRUNCATE',
  'UNION',
  'UNIQUE',
  'UPDATE',
  'USING',
  'VACUUM',
  'VALUES',
  'VIEW',
  'WAIT',
  'WHEN',
  'WHERE',
  'WINDOW',
  'WITH',
]);

const KEYWORD_SPACE_BEFORE_LPAREN = new Set([
  'AND',
  'AS',
  'CASE',
  'ELSE',
  'EXISTS',
  'FROM',
  'HAVING',
  'IN',
  'JOIN',
  'NOT',
  'ON',
  'OR',
  'OVER',
  'SELECT',
  'THEN',
  'USING',
  'VALUES',
  'WHEN',
  'WHERE',
  'WITH',
]);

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

function isDisallowedControlChar(code: number): boolean {
  if (isAsciiWhitespace(code)) return false;
  return (code >= 0 && code < 32) || code === 127;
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

interface ScanResult {
  statementHeads: SqlHeadToken[][];
  structuralDiagnostics: PostJobSqlDiagnostic[];
}

/**
 * Single-pass zero-dependency scanner that:
 * 1. Extracts up to 6 leading head tokens per top-level `;`-delimited SQL statement (mirroring
 *    `extract_sql_statement_heads` in `crates/unbak-core/src/sink.rs`).
 * 2. Detects structural syntax issues (unterminated quotes/identifiers/dollar-quotes/block
 *    comments, unbalanced parentheses, and empty `SELECT FROM` projection lists) with exact
 *    1-based line/column and 0-based offset coordinates.
 */
function scanSqlStructureAndHeads(sql: string, dialect: PostJobSqlDialect): ScanResult {
  const len = sql.length;
  const allowBackslashEscape = dialect === 'clickhouse';
  let pos = 0;
  let line = 1;
  let column = 1;
  const openParens: Position[] = [];
  const statements: SqlHeadToken[][] = [];
  let current: SqlHeadToken[] = [];
  const structuralDiagnostics: PostJobSqlDiagnostic[] = [];

  // Track recent top-level words within a statement for zero-false-positive SELECT FROM detection.
  let prevTopWord: { upper: string; pos: Position } | null = null;
  let prevPrevTopWord: string | null = null;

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
      const commentStart: Position = { line, column, offset: pos };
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
      if (depth > 0) {
        structuralDiagnostics.push({
          severity: 'warning',
          source: 'syntax',
          message: 'Unterminated block comment (`/* ... */`).',
          ...commentStart,
        });
      }
      continue;
    }

    // Single-quoted string literal: '...' (with '' escaping, plus \' in ClickHouse mode)
    if (code === 39) {
      const quoteStart: Position = { line, column, offset: pos };
      if (openParens.length === 0 && current.length < MAX_HEAD_TOKENS) {
        current.push({ kind: 'other', ...quoteStart });
      }
      prevPrevTopWord = prevTopWord?.upper ?? null;
      prevTopWord = null;
      advance();
      let closed = false;
      while (pos < len) {
        const ch = sql.charCodeAt(pos);
        advance();
        if (allowBackslashEscape && ch === 92) {
          if (pos < len) {
            advance();
          }
          continue;
        }
        if (ch === 39) {
          if (sql.charCodeAt(pos) === 39) {
            advance();
          } else {
            closed = true;
            break;
          }
        }
      }
      if (!closed) {
        structuralDiagnostics.push({
          severity: 'warning',
          source: 'syntax',
          message: 'Unterminated single-quoted string literal.',
          ...quoteStart,
        });
      }
      continue;
    }

    // Double-quoted identifier: "..." (with "" escaping, plus \" in ClickHouse mode)
    if (code === 34) {
      const quoteStart: Position = { line, column, offset: pos };
      if (openParens.length === 0 && current.length < MAX_HEAD_TOKENS) {
        current.push({ kind: 'other', ...quoteStart });
      }
      prevPrevTopWord = prevTopWord?.upper ?? null;
      prevTopWord = null;
      advance();
      let closed = false;
      while (pos < len) {
        const ch = sql.charCodeAt(pos);
        advance();
        if (allowBackslashEscape && ch === 92) {
          if (pos < len) {
            advance();
          }
          continue;
        }
        if (ch === 34) {
          if (sql.charCodeAt(pos) === 34) {
            advance();
          } else {
            closed = true;
            break;
          }
        }
      }
      if (!closed) {
        structuralDiagnostics.push({
          severity: 'warning',
          source: 'syntax',
          message: 'Unterminated double-quoted identifier.',
          ...quoteStart,
        });
      }
      continue;
    }

    // Backtick-quoted identifier: `...` (with `` escaping, plus \` in ClickHouse mode)
    if (code === 96) {
      const quoteStart: Position = { line, column, offset: pos };
      if (openParens.length === 0 && current.length < MAX_HEAD_TOKENS) {
        current.push({ kind: 'other', ...quoteStart });
      }
      prevPrevTopWord = prevTopWord?.upper ?? null;
      prevTopWord = null;
      advance();
      let closed = false;
      while (pos < len) {
        const ch = sql.charCodeAt(pos);
        advance();
        if (allowBackslashEscape && ch === 92) {
          if (pos < len) {
            advance();
          }
          continue;
        }
        if (ch === 96) {
          if (sql.charCodeAt(pos) === 96) {
            advance();
          } else {
            closed = true;
            break;
          }
        }
      }
      if (!closed) {
        structuralDiagnostics.push({
          severity: 'warning',
          source: 'syntax',
          message: 'Unterminated backtick-quoted identifier.',
          ...quoteStart,
        });
      }
      continue;
    }

    // Dollar-quoted string: $tag$...$tag$ or $$...$$
    if (code === 36) {
      const tagMatch = parseDollarQuoteTag(sql, pos);
      if (tagMatch) {
        const quoteStart: Position = { line, column, offset: pos };
        if (openParens.length === 0 && current.length < MAX_HEAD_TOKENS) {
          current.push({ kind: 'other', ...quoteStart });
        }
        prevPrevTopWord = prevTopWord?.upper ?? null;
        prevTopWord = null;
        advance(tagMatch.tagEnd - pos);
        const endIdx = sql.indexOf(tagMatch.tag, pos);
        if (endIdx === -1) {
          structuralDiagnostics.push({
            severity: 'warning',
            source: 'syntax',
            message: `Unterminated dollar-quoted string (${tagMatch.tag}).`,
            ...quoteStart,
          });
          advance(len - pos);
        } else {
          advance(endIdx + tagMatch.tag.length - pos);
        }
        continue;
      }
    }

    // Top-level statement delimiter
    if (code === 59 && openParens.length === 0) {
      if (current.length > 0) {
        statements.push(current);
        current = [];
      }
      prevTopWord = null;
      prevPrevTopWord = null;
      advance();
      continue;
    }

    // Parentheses
    if (code === 40) {
      const parenPos: Position = { line, column, offset: pos };
      if (openParens.length === 0 && current.length < MAX_HEAD_TOKENS) {
        current.push({ kind: 'paren_group', ...parenPos });
      }
      openParens.push(parenPos);
      prevPrevTopWord = prevTopWord?.upper ?? null;
      prevTopWord = null;
      advance();
      continue;
    }
    if (code === 41) {
      const parenPos: Position = { line, column, offset: pos };
      if (openParens.length === 0) {
        structuralDiagnostics.push({
          severity: 'warning',
          source: 'syntax',
          message: 'Unexpected closing parenthesis `)` with no matching `(`.',
          ...parenPos,
        });
      } else {
        openParens.pop();
      }
      prevPrevTopWord = prevTopWord?.upper ?? null;
      prevTopWord = null;
      advance();
      continue;
    }

    // Unquoted ASCII word / keyword
    if (isAsciiAlpha(code) || code === 95) {
      const startPos: Position = { line, column, offset: pos };
      advance();
      while (pos < len) {
        const ch = sql.charCodeAt(pos);
        if (isAsciiAlpha(ch) || isAsciiDigit(ch) || ch === 95) {
          advance();
        } else {
          break;
        }
      }
      const upper = sql.slice(startPos.offset, pos).toUpperCase();
      if (openParens.length === 0) {
        if (current.length < MAX_HEAD_TOKENS) {
          current.push({
            kind: 'word',
            word: upper,
            ...startPos,
          });
        }
        if (
          upper === 'FROM' &&
          (prevTopWord?.upper === 'SELECT' ||
            (prevTopWord?.upper === 'DISTINCT' && prevPrevTopWord === 'SELECT'))
        ) {
          structuralDiagnostics.push({
            severity: 'warning',
            source: 'syntax',
            message: 'Expected column or expression between `SELECT` and `FROM`.',
            ...startPos,
          });
        }
        prevPrevTopWord = prevTopWord?.upper ?? null;
        prevTopWord = { upper, pos: startPos };
      }
      continue;
    }

    if (openParens.length === 0 && current.length < MAX_HEAD_TOKENS) {
      current.push({ kind: 'other', line, column, offset: pos });
    }
    if (openParens.length === 0) {
      prevPrevTopWord = prevTopWord?.upper ?? null;
      prevTopWord = null;
    }
    advance();
  }

  if (current.length > 0) {
    statements.push(current);
  }

  for (const unclosed of openParens) {
    structuralDiagnostics.push({
      severity: 'warning',
      source: 'syntax',
      message: 'Unclosed opening parenthesis `(`.',
      ...unclosed,
    });
  }

  return { statementHeads: statements, structuralDiagnostics };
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

function collectCommonSafetyDiagnostics(sql: string): PostJobSqlDiagnostic[] {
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

  return diagnostics;
}

function validateClickHouseIdent(
  ident: string,
  role: string,
  pos: Position,
): PostJobSqlDiagnostic | null {
  if (!ident) {
    return {
      severity: 'error',
      source: 'safety',
      message: `${role} identifier must not be empty.`,
      ...pos,
    };
  }
  if (ident.length > MAX_IDENT_BYTES) {
    return {
      severity: 'error',
      source: 'safety',
      message: `${role} identifier exceeds maximum length of ${MAX_IDENT_BYTES} characters.`,
      ...pos,
    };
  }
  if (!STRICT_IDENT_RE.test(ident)) {
    return {
      severity: 'error',
      source: 'safety',
      message: `${role} identifier \`${ident}\` must start with an ASCII letter or underscore and contain only ASCII letters, digits, and underscores.`,
      ...pos,
    };
  }
  return null;
}

function isChKeyword(token: ClickHouseToken | undefined, expectedUpper: string): boolean {
  return token?.kind === 'word' && token.value.toUpperCase() === expectedUpper;
}

function asChIdent(token: ClickHouseToken | undefined): string | null {
  if (!token) return null;
  return token.kind === 'word' || token.kind === 'quoted_ident' ? token.value : null;
}

/**
 * Tokenizes ClickHouse post-commit SQL into top-level `;`-delimited statements with exact
 * token positions (mirroring `split_sql_statements` + `tokenize_statement` in
 * `crates/unbak-core/src/post_commit_sql.rs`).
 */
function tokenizeClickHouseStatements(sql: string): {
  statements: ClickHouseToken[][];
  controlDiagnostics: PostJobSqlDiagnostic[];
} {
  const len = sql.length;
  let pos = 0;
  let line = 1;
  let column = 1;
  const statements: ClickHouseToken[][] = [];
  let current: ClickHouseToken[] = [];
  const controlDiagnostics: PostJobSqlDiagnostic[] = [];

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

    if (code !== 0 && isDisallowedControlChar(code)) {
      controlDiagnostics.push({
        severity: 'error',
        source: 'safety',
        message: 'Post-commit SQL contains disallowed control characters.',
        line,
        column,
        offset: pos,
      });
      advance();
      continue;
    }

    // Line comment
    if (code === 45 && sql.charCodeAt(pos + 1) === 45) {
      advance(2);
      while (pos < len) {
        const isNl = sql.charCodeAt(pos) === 10;
        advance();
        if (isNl) break;
      }
      continue;
    }

    // Nested block comment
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

    if (code === 59) {
      if (current.length > 0) {
        statements.push(current);
        current = [];
      }
      advance();
      continue;
    }

    const startPos: Position = { line, column, offset: pos };

    if (code === 46) {
      advance();
      current.push({ kind: 'dot', value: '.', ...startPos });
      continue;
    }
    if (code === 40) {
      advance();
      current.push({ kind: 'lparen', value: '(', ...startPos });
      continue;
    }
    if (code === 41) {
      advance();
      current.push({ kind: 'rparen', value: ')', ...startPos });
      continue;
    }

    if (code === 39) {
      advance();
      let lit = '';
      while (pos < len) {
        const ch = sql.charCodeAt(pos);
        const charStr = sql[pos]!;
        advance();
        if (ch === 92 && pos < len) {
          lit += sql[pos]!;
          advance();
        } else if (ch === 39) {
          if (sql.charCodeAt(pos) === 39) {
            lit += "'";
            advance();
          } else {
            break;
          }
        } else {
          lit += charStr;
        }
      }
      current.push({ kind: 'string_literal', value: lit, ...startPos });
      continue;
    }

    if (code === 34 || code === 96) {
      const quoteCode = code;
      const quoteChar = sql[pos]!;
      advance();
      let ident = '';
      while (pos < len) {
        const ch = sql.charCodeAt(pos);
        const charStr = sql[pos]!;
        advance();
        if (ch === 92 && pos < len) {
          ident += sql[pos]!;
          advance();
        } else if (ch === quoteCode) {
          if (sql.charCodeAt(pos) === quoteCode) {
            ident += quoteChar;
            advance();
          } else {
            break;
          }
        } else {
          ident += charStr;
        }
      }
      current.push({ kind: 'quoted_ident', value: ident, ...startPos });
      continue;
    }

    if (isAsciiAlpha(code) || code === 95) {
      advance();
      while (pos < len) {
        const ch = sql.charCodeAt(pos);
        if (isAsciiAlpha(ch) || isAsciiDigit(ch) || ch === 95) {
          advance();
        } else {
          break;
        }
      }
      current.push({ kind: 'word', value: sql.slice(startPos.offset, pos), ...startPos });
      continue;
    }

    if (isAsciiDigit(code)) {
      advance();
      while (pos < len && isAsciiDigit(sql.charCodeAt(pos))) {
        advance();
      }
      current.push({ kind: 'number', value: sql.slice(startPos.offset, pos), ...startPos });
      continue;
    }

    const other = sql[pos]!;
    advance();
    current.push({ kind: 'punct', value: other, ...startPos });
  }

  if (current.length > 0) {
    statements.push(current);
  }

  return { statements, controlDiagnostics };
}

function parseClickHouseScopedTarget(
  tokens: readonly ClickHouseToken[],
  pos: number,
  allowedDatabase: string | null | undefined,
  role: string,
  fallbackPos: Position,
): { nextIndex: number; error: PostJobSqlDiagnostic | null } {
  const firstToken = tokens[pos];
  const firstIdent = asChIdent(firstToken);
  if (!firstToken || firstIdent === null) {
    return {
      nextIndex: pos,
      error: {
        severity: 'error',
        source: 'safety',
        message: `Expected ${role} identifier in ClickHouse post-commit SQL.`,
        ...(firstToken ?? fallbackPos),
      },
    };
  }

  if (tokens[pos + 1]?.kind === 'dot') {
    const db = firstIdent;
    const dbErr = validateClickHouseIdent(db, 'database', firstToken);
    if (dbErr) return { nextIndex: pos + 1, error: dbErr };

    const objToken = tokens[pos + 2];
    const objIdent = asChIdent(objToken);
    if (!objToken || objIdent === null) {
      return {
        nextIndex: pos + 2,
        error: {
          severity: 'error',
          source: 'safety',
          message: `Expected ${role} name after \`${db}.\` in ClickHouse post-commit SQL.`,
          ...(objToken ?? tokens[pos + 1] ?? firstToken),
        },
      };
    }
    const objErr = validateClickHouseIdent(objIdent, role, objToken);
    if (objErr) return { nextIndex: pos + 3, error: objErr };

    if (typeof allowedDatabase === 'string' && allowedDatabase.length > 0) {
      if (db !== allowedDatabase) {
        return {
          nextIndex: pos + 3,
          error: {
            severity: 'error',
            source: 'safety',
            message: `Cross-database reference \`${db}.${objIdent}\` is not permitted; statements must target configured database \`${allowedDatabase}\`.`,
            ...firstToken,
          },
        };
      }
    } else if (allowedDatabase === null) {
      return {
        nextIndex: pos + 3,
        error: {
          severity: 'error',
          source: 'safety',
          message: `Database-qualified reference \`${db}.${objIdent}\` requires a configured ClickHouse database on the sink.`,
          ...firstToken,
        },
      };
    }

    return { nextIndex: pos + 3, error: null };
  }

  const identErr = validateClickHouseIdent(firstIdent, role, firstToken);
  if (identErr) return { nextIndex: pos + 1, error: identErr };
  return { nextIndex: pos + 1, error: null };
}

/**
 * Mirrors `validate_single_statement` in `crates/unbak-core/src/post_commit_sql.rs`.
 */
function validateClickHouseStatement(
  tokens: readonly ClickHouseToken[],
  allowedDatabase: string | null | undefined,
): PostJobSqlDiagnostic | null {
  if (tokens.length === 0) return null;
  const head = tokens[0]!;

  // 1. Check blocked external table functions anywhere in the statement.
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    const name = asChIdent(tokens[i]);
    if (name !== null && tokens[i + 1]?.kind === 'lparen') {
      const lower = name.toLowerCase();
      if (BLOCKED_CLICKHOUSE_TABLE_FUNCTIONS.has(lower)) {
        return {
          severity: 'error',
          source: 'safety',
          message: `ClickHouse external table function \`${lower}()\` is not permitted in post-commit SQL.`,
          line: tokens[i]!.line,
          column: tokens[i]!.column,
          offset: tokens[i]!.offset,
        };
      }
    }
  }

  // 2. SYSTEM REFRESH/WAIT VIEW [db.]view | SYSTEM RELOAD DICTIONARY [db.]dict | SYSTEM RELOAD DICTIONARIES
  if (isChKeyword(tokens[0], 'SYSTEM')) {
    if (
      tokens.length >= 3 &&
      (isChKeyword(tokens[1], 'REFRESH') || isChKeyword(tokens[1], 'WAIT')) &&
      isChKeyword(tokens[2], 'VIEW')
    ) {
      const { nextIndex, error } = parseClickHouseScopedTarget(
        tokens,
        3,
        allowedDatabase,
        'view',
        tokens[2]!,
      );
      if (error) return error;
      if (nextIndex !== tokens.length) {
        const trailing = tokens[nextIndex]!;
        return {
          severity: 'error',
          source: 'safety',
          message: 'Unexpected trailing tokens in `SYSTEM REFRESH/WAIT VIEW` statement.',
          line: trailing.line,
          column: trailing.column,
          offset: trailing.offset,
        };
      }
      return null;
    }

    if (
      tokens.length === 3 &&
      isChKeyword(tokens[1], 'RELOAD') &&
      isChKeyword(tokens[2], 'DICTIONARIES')
    ) {
      return null;
    }

    if (
      tokens.length >= 3 &&
      isChKeyword(tokens[1], 'RELOAD') &&
      isChKeyword(tokens[2], 'DICTIONARY')
    ) {
      const { nextIndex, error } = parseClickHouseScopedTarget(
        tokens,
        3,
        allowedDatabase,
        'dictionary',
        tokens[2]!,
      );
      if (error) return error;
      if (nextIndex !== tokens.length) {
        const trailing = tokens[nextIndex]!;
        return {
          severity: 'error',
          source: 'safety',
          message: 'Unexpected trailing tokens in `SYSTEM RELOAD DICTIONARY` statement.',
          line: trailing.line,
          column: trailing.column,
          offset: trailing.offset,
        };
      }
      return null;
    }

    return {
      severity: 'error',
      source: 'safety',
      message:
        'Unsupported `SYSTEM` command in ClickHouse post-commit SQL; only `SYSTEM REFRESH VIEW`, `SYSTEM WAIT VIEW`, `SYSTEM RELOAD DICTIONARY`, and `SYSTEM RELOAD DICTIONARIES` are allowed.',
      line: head.line,
      column: head.column,
      offset: head.offset,
    };
  }

  // 3. REFRESH MATERIALIZED VIEW [db.]view
  if (
    tokens.length >= 3 &&
    isChKeyword(tokens[0], 'REFRESH') &&
    isChKeyword(tokens[1], 'MATERIALIZED') &&
    isChKeyword(tokens[2], 'VIEW')
  ) {
    const { nextIndex, error } = parseClickHouseScopedTarget(
      tokens,
      3,
      allowedDatabase,
      'view',
      tokens[2]!,
    );
    if (error) return error;
    if (nextIndex !== tokens.length) {
      const trailing = tokens[nextIndex]!;
      return {
        severity: 'error',
        source: 'safety',
        message: 'Unexpected trailing tokens in `REFRESH MATERIALIZED VIEW` statement.',
        line: trailing.line,
        column: trailing.column,
        offset: trailing.offset,
      };
    }
    return null;
  }

  // 4. OPTIMIZE TABLE [db.]table [PARTITION [ID] <value>] [FINAL] [DEDUPLICATE]
  if (tokens.length >= 2 && isChKeyword(tokens[0], 'OPTIMIZE') && isChKeyword(tokens[1], 'TABLE')) {
    const target = parseClickHouseScopedTarget(tokens, 2, allowedDatabase, 'table', tokens[1]!);
    if (target.error) return target.error;
    let idx = target.nextIndex;

    if (isChKeyword(tokens[idx], 'PARTITION')) {
      const partToken = tokens[idx]!;
      idx += 1;
      if (isChKeyword(tokens[idx], 'ID')) {
        idx += 1;
      }
      const valToken = tokens[idx];
      if (
        valToken &&
        (valToken.kind === 'string_literal' ||
          valToken.kind === 'number' ||
          valToken.kind === 'word' ||
          valToken.kind === 'quoted_ident')
      ) {
        idx += 1;
      } else {
        const errPos = valToken ?? partToken;
        return {
          severity: 'error',
          source: 'safety',
          message:
            'Expected partition literal or identifier after `PARTITION` in `OPTIMIZE TABLE`.',
          line: errPos.line,
          column: errPos.column,
          offset: errPos.offset,
        };
      }
    }

    if (isChKeyword(tokens[idx], 'FINAL')) {
      idx += 1;
    }
    if (isChKeyword(tokens[idx], 'DEDUPLICATE')) {
      idx += 1;
    }

    if (idx !== tokens.length) {
      const trailing = tokens[idx]!;
      return {
        severity: 'error',
        source: 'safety',
        message: 'Unexpected trailing tokens in `OPTIMIZE TABLE` statement.',
        line: trailing.line,
        column: trailing.column,
        offset: trailing.offset,
      };
    }
    return null;
  }

  return {
    severity: 'error',
    source: 'safety',
    message:
      'ClickHouse post-commit SQL only permits maintenance statements (`SYSTEM REFRESH VIEW`, `SYSTEM WAIT VIEW`, `SYSTEM RELOAD DICTIONARY`, `SYSTEM RELOAD DICTIONARIES`, `REFRESH MATERIALIZED VIEW`, `OPTIMIZE TABLE`) scoped to the configured database.',
    line: head.line,
    column: head.column,
    offset: head.offset,
  };
}

/**
 * Validates post-job SQL using zero-dependency safety and structural syntax scanners.
 *
 * - Default dialect mirrors `validate_post_commit_sql` in `crates/unbak-core/src/sink.rs`.
 * - ClickHouse dialect (`options.dialect === 'clickhouse'`) mirrors
 *   `validate_clickhouse_post_commit_sql` in `crates/unbak-core/src/post_commit_sql.rs`.
 * - Structural syntax diagnostics (unterminated quotes/comments, unbalanced parens, missing
 *   `SELECT` projection) are returned as non-blocking warnings so destination-specific dialects
 *   can still be saved.
 */
export function validatePostJobSql(
  sql: string,
  options: PostJobSqlValidationOptions = {},
): PostJobSqlValidationResult {
  if (!sql.trim()) {
    return { status: 'empty', diagnostics: [] };
  }

  const dialect = options.dialect ?? 'default';
  const diagnostics = collectCommonSafetyDiagnostics(sql);
  const { statementHeads, structuralDiagnostics } = scanSqlStructureAndHeads(sql, dialect);

  if (dialect === 'clickhouse') {
    const { statements, controlDiagnostics } = tokenizeClickHouseStatements(sql);
    diagnostics.push(...controlDiagnostics);
    for (const stmtTokens of statements) {
      const violation = validateClickHouseStatement(stmtTokens, options.allowedDatabase);
      if (violation) {
        diagnostics.push(violation);
      }
    }
  } else {
    for (const tokens of statementHeads) {
      const violation = checkStatementHeadSafety(tokens);
      if (violation) {
        diagnostics.push(violation);
      }
    }
  }

  diagnostics.push(...structuralDiagnostics);
  diagnostics.sort((a, b) => a.line - b.line || a.column - b.column);

  const hasError = diagnostics.some((item) => item.severity === 'error');
  const hasWarning = diagnostics.some((item) => item.severity === 'warning');

  return {
    status: hasError ? 'error' : hasWarning ? 'warning' : 'valid',
    diagnostics,
  };
}

function tokenizeForFormat(sql: string): FormatToken[] {
  const len = sql.length;
  let pos = 0;
  const tokens: FormatToken[] = [];

  while (pos < len) {
    const code = sql.charCodeAt(pos);

    if (isAsciiWhitespace(code)) {
      pos += 1;
      continue;
    }

    // Line comment
    if (code === 45 && sql.charCodeAt(pos + 1) === 45) {
      const start = pos;
      pos += 2;
      while (pos < len && sql.charCodeAt(pos) !== 10) {
        pos += 1;
      }
      tokens.push({ kind: 'line_comment', text: sql.slice(start, pos).trimEnd() });
      continue;
    }

    // Nested block comment
    if (code === 47 && sql.charCodeAt(pos + 1) === 42) {
      const start = pos;
      pos += 2;
      let depth = 1;
      while (pos < len && depth > 0) {
        if (sql.charCodeAt(pos) === 47 && sql.charCodeAt(pos + 1) === 42) {
          depth += 1;
          pos += 2;
        } else if (sql.charCodeAt(pos) === 42 && sql.charCodeAt(pos + 1) === 47) {
          depth -= 1;
          pos += 2;
        } else {
          pos += 1;
        }
      }
      tokens.push({ kind: 'block_comment', text: sql.slice(start, pos) });
      continue;
    }

    // Quoted strings and identifiers ('...', "...", `...`)
    if (code === 39 || code === 34 || code === 96) {
      const quote = code;
      const start = pos;
      pos += 1;
      while (pos < len) {
        const ch = sql.charCodeAt(pos);
        pos += 1;
        if (ch === quote) {
          if (sql.charCodeAt(pos) === quote) {
            pos += 1;
          } else {
            break;
          }
        }
      }
      tokens.push({ kind: 'quoted', text: sql.slice(start, pos) });
      continue;
    }

    // Dollar-quoted string
    if (code === 36) {
      const tagMatch = parseDollarQuoteTag(sql, pos);
      if (tagMatch) {
        const start = pos;
        pos = tagMatch.tagEnd;
        const endIdx = sql.indexOf(tagMatch.tag, pos);
        pos = endIdx === -1 ? len : endIdx + tagMatch.tag.length;
        tokens.push({ kind: 'quoted', text: sql.slice(start, pos) });
        continue;
      }
    }

    if (code === 40) {
      tokens.push({ kind: 'lparen', text: '(' });
      pos += 1;
      continue;
    }
    if (code === 41) {
      tokens.push({ kind: 'rparen', text: ')' });
      pos += 1;
      continue;
    }
    if (code === 44) {
      tokens.push({ kind: 'comma', text: ',' });
      pos += 1;
      continue;
    }
    if (code === 59) {
      tokens.push({ kind: 'semicolon', text: ';' });
      pos += 1;
      continue;
    }
    if (code === 46) {
      tokens.push({ kind: 'dot', text: '.' });
      pos += 1;
      continue;
    }
    if (code === 58 && sql.charCodeAt(pos + 1) === 58) {
      tokens.push({ kind: 'double_colon', text: '::' });
      pos += 2;
      continue;
    }

    // Multi-char operators: <>, !=, <=, >=, ||, ->, ->>
    const twoChar = sql.slice(pos, pos + 2);
    if (
      twoChar === '<>' ||
      twoChar === '!=' ||
      twoChar === '<=' ||
      twoChar === '>=' ||
      twoChar === '||'
    ) {
      tokens.push({ kind: 'operator', text: twoChar });
      pos += 2;
      continue;
    }
    if (twoChar === '->') {
      if (sql.charCodeAt(pos + 2) === 62) {
        tokens.push({ kind: 'operator', text: '->>' });
        pos += 3;
      } else {
        tokens.push({ kind: 'operator', text: '->' });
        pos += 2;
      }
      continue;
    }

    // Word / identifier / keyword
    if (isAsciiAlpha(code) || code === 95) {
      const start = pos;
      pos += 1;
      while (pos < len) {
        const ch = sql.charCodeAt(pos);
        if (isAsciiAlpha(ch) || isAsciiDigit(ch) || ch === 95) {
          pos += 1;
        } else {
          break;
        }
      }
      const raw = sql.slice(start, pos);
      const upper = raw.toUpperCase();
      tokens.push({
        kind: 'word',
        text: SQL_KEYWORDS.has(upper) ? upper : raw,
        upper,
      });
      continue;
    }

    // Number literal (integer or decimal)
    if (isAsciiDigit(code)) {
      const start = pos;
      pos += 1;
      while (pos < len && isAsciiDigit(sql.charCodeAt(pos))) {
        pos += 1;
      }
      if (sql.charCodeAt(pos) === 46 && isAsciiDigit(sql.charCodeAt(pos + 1))) {
        pos += 1;
        while (pos < len && isAsciiDigit(sql.charCodeAt(pos))) {
          pos += 1;
        }
      }
      tokens.push({ kind: 'number', text: sql.slice(start, pos) });
      continue;
    }

    tokens.push({ kind: 'operator', text: sql[pos]! });
    pos += 1;
  }

  return tokens;
}

interface ClauseMatch {
  label: string;
  tokenCount: number;
  indentBody: boolean;
  clauseKey: string;
}

function matchTopLevelClause(tokens: readonly FormatToken[], idx: number): ClauseMatch | null {
  const t0 = tokens[idx];
  if (!t0 || t0.kind !== 'word' || !t0.upper) return null;
  const w0 = t0.upper;
  const w1 = tokens[idx + 1]?.kind === 'word' ? tokens[idx + 1]?.upper : undefined;
  const w2 = tokens[idx + 2]?.kind === 'word' ? tokens[idx + 2]?.upper : undefined;

  if ((w0 === 'LEFT' || w0 === 'RIGHT' || w0 === 'FULL') && w1 === 'OUTER' && w2 === 'JOIN') {
    return { label: `${w0} OUTER JOIN`, tokenCount: 3, indentBody: false, clauseKey: 'JOIN' };
  }
  if (
    (w0 === 'INNER' || w0 === 'LEFT' || w0 === 'RIGHT' || w0 === 'FULL' || w0 === 'CROSS') &&
    w1 === 'JOIN'
  ) {
    return { label: `${w0} JOIN`, tokenCount: 2, indentBody: false, clauseKey: 'JOIN' };
  }
  if (w0 === 'GROUP' && w1 === 'BY') {
    return { label: 'GROUP BY', tokenCount: 2, indentBody: true, clauseKey: 'GROUP BY' };
  }
  if (w0 === 'ORDER' && w1 === 'BY') {
    return { label: 'ORDER BY', tokenCount: 2, indentBody: true, clauseKey: 'ORDER BY' };
  }
  if (w0 === 'UNION' && w1 === 'ALL') {
    return { label: 'UNION ALL', tokenCount: 2, indentBody: false, clauseKey: 'UNION' };
  }

  switch (w0) {
    case 'SELECT':
      return { label: 'SELECT', tokenCount: 1, indentBody: true, clauseKey: 'SELECT' };
    case 'FROM':
      return { label: 'FROM', tokenCount: 1, indentBody: true, clauseKey: 'FROM' };
    case 'WHERE':
      return { label: 'WHERE', tokenCount: 1, indentBody: true, clauseKey: 'WHERE' };
    case 'HAVING':
      return { label: 'HAVING', tokenCount: 1, indentBody: true, clauseKey: 'HAVING' };
    case 'LIMIT':
      return { label: 'LIMIT', tokenCount: 1, indentBody: false, clauseKey: 'LIMIT' };
    case 'OFFSET':
      return { label: 'OFFSET', tokenCount: 1, indentBody: false, clauseKey: 'OFFSET' };
    case 'JOIN':
      return { label: 'JOIN', tokenCount: 1, indentBody: false, clauseKey: 'JOIN' };
    case 'UNION':
    case 'INTERSECT':
    case 'EXCEPT':
      return { label: w0, tokenCount: 1, indentBody: false, clauseKey: w0 };
    case 'SET':
      return { label: 'SET', tokenCount: 1, indentBody: true, clauseKey: 'SET' };
    case 'VALUES':
      return { label: 'VALUES', tokenCount: 1, indentBody: false, clauseKey: 'VALUES' };
    case 'RETURNING':
      return { label: 'RETURNING', tokenCount: 1, indentBody: true, clauseKey: 'RETURNING' };
    default:
      return null;
  }
}

function formatSqlTokens(tokens: readonly FormatToken[]): string {
  const INDENT = '  ';
  let out = '';
  let atLineStart = true;
  let indentLevel = 0;
  let parenDepth = 0;
  let activeClause: string | null = null;
  let prevToken: FormatToken | null = null;

  const newline = (nextIndent = indentLevel) => {
    out = out.replace(/[ \t]+$/, '');
    if (out.length > 0 && !out.endsWith('\n')) {
      out += '\n';
    }
    indentLevel = nextIndent;
    atLineStart = true;
  };

  const writeToken = (text: string, addLeadingSpace: boolean) => {
    if (atLineStart) {
      out += INDENT.repeat(indentLevel) + text;
      atLineStart = false;
    } else {
      out += (addLeadingSpace ? ' ' : '') + text;
    }
  };

  const needsSpaceBefore = (token: FormatToken, prev: FormatToken | null): boolean => {
    if (!prev) return false;
    if (prev.kind === 'lparen' || prev.kind === 'dot' || prev.kind === 'double_colon') return false;
    if (token.kind === 'rparen' || token.kind === 'comma' || token.kind === 'semicolon') {
      return false;
    }
    if (token.kind === 'dot' || token.kind === 'double_colon') return false;
    if (token.kind === 'lparen') {
      if (prev.kind === 'word' && prev.upper && KEYWORD_SPACE_BEFORE_LPAREN.has(prev.upper)) {
        return true;
      }
      if (prev.kind === 'operator' || prev.kind === 'comma') return true;
      return false;
    }
    return true;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;

    if (token.kind === 'line_comment') {
      if (!atLineStart) {
        newline(indentLevel);
      }
      writeToken(token.text, false);
      newline(indentLevel);
      prevToken = null;
      continue;
    }

    if (token.kind === 'block_comment') {
      writeToken(token.text, needsSpaceBefore(token, prevToken));
      prevToken = token;
      continue;
    }

    if (token.kind === 'semicolon') {
      writeToken(';', false);
      activeClause = null;
      indentLevel = 0;
      prevToken = null;
      if (i + 1 < tokens.length) {
        out = out.replace(/[ \t]+$/, '') + '\n\n';
        atLineStart = true;
      }
      continue;
    }

    if (parenDepth === 0) {
      const clause = matchTopLevelClause(tokens, i);
      if (clause) {
        if (!atLineStart) {
          newline(0);
        } else {
          indentLevel = 0;
        }
        writeToken(clause.label, false);
        activeClause = clause.clauseKey;
        i += clause.tokenCount - 1;
        prevToken = tokens[i]!;
        const nextToken = tokens[i + 1];
        if (clause.indentBody && nextToken && nextToken.kind !== 'semicolon') {
          newline(1);
          prevToken = null;
        }
        continue;
      }

      if (
        token.kind === 'word' &&
        (token.upper === 'AND' || token.upper === 'OR') &&
        (activeClause === 'WHERE' || activeClause === 'HAVING')
      ) {
        newline(1);
        writeToken(token.text, false);
        prevToken = token;
        continue;
      }

      if (
        token.kind === 'comma' &&
        (activeClause === 'SELECT' || activeClause === 'SET' || activeClause === 'RETURNING')
      ) {
        writeToken(',', false);
        newline(1);
        prevToken = null;
        continue;
      }
    }

    if (token.kind === 'lparen') {
      writeToken('(', needsSpaceBefore(token, prevToken));
      parenDepth += 1;
      prevToken = token;
      continue;
    }

    if (token.kind === 'rparen') {
      parenDepth = Math.max(0, parenDepth - 1);
      writeToken(')', false);
      prevToken = token;
      continue;
    }

    writeToken(token.text, needsSpaceBefore(token, prevToken));
    prevToken = token;
  }

  return out.trimEnd();
}

/**
 * Formats post-job SQL deterministically with 2-space indentation and uppercase SQL keywords
 * using a zero-dependency tokenizer/formatter.
 *
 * When malformed SQL (unclosed quotes/comments or unbalanced parentheses) blocks formatting,
 * returns the original script unchanged along with a `formatter` diagnostic containing the
 * 1-based line/column and 0-based offset.
 */
export function beautifyPostJobSql(sql: string): BeautifyPostJobSqlResult {
  if (!sql.trim()) {
    return { formatted: sql, changed: false, error: null };
  }

  const { structuralDiagnostics } = scanSqlStructureAndHeads(sql, 'default');
  const blockingError = structuralDiagnostics.find(
    (diag) =>
      diag.message.startsWith('Unterminated') ||
      diag.message.startsWith('Unexpected closing parenthesis') ||
      diag.message.startsWith('Unclosed opening parenthesis'),
  );
  if (blockingError) {
    return {
      formatted: sql,
      changed: false,
      error: {
        ...blockingError,
        source: 'formatter',
      },
    };
  }

  const tokens = tokenizeForFormat(sql);
  const formatted = formatSqlTokens(tokens);
  return {
    formatted,
    changed: formatted !== sql,
    error: null,
  };
}
