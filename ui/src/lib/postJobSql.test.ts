import { describe, expect, it } from 'vitest';
import { beautifyPostJobSql, validatePostJobSql } from './postJobSql';

describe('postJobSql', () => {
  describe('validatePostJobSql (default dialect)', () => {
    it('returns empty status for whitespace-only scripts', () => {
      expect(validatePostJobSql('   \n\t  ')).toEqual({ status: 'empty', diagnostics: [] });
    });

    it('accepts valid single-statement and multi-statement SQL', () => {
      const result = validatePostJobSql(
        "SELECT id, name FROM analytics.orders;\nINSERT INTO ops.job_audit (job_name) VALUES ('mv_orders');",
      );
      expect(result.status).toBe('valid');
      expect(result.diagnostics).toEqual([]);
    });

    it('accepts comment-only SQL without spurious diagnostics', () => {
      const result = validatePostJobSql('-- Only a comment\n/* Nested /* block */ comment */');
      expect(result.status).toBe('valid');
      expect(result.diagnostics).toEqual([]);
    });

    it('extracts 1-based line, column, and offset for structural SQL syntax warnings', () => {
      const sql = 'SELECT 1;\nSELECT FROM broken_table;';
      const result = validatePostJobSql(sql);
      expect(result.status).toBe('warning');
      expect(result.diagnostics).toHaveLength(1);
      const diagnostic = result.diagnostics[0]!;
      expect(diagnostic.severity).toBe('warning');
      expect(diagnostic.source).toBe('syntax');
      expect(diagnostic.line).toBe(2);
      expect(diagnostic.column).toBe(8);
      expect(diagnostic.offset).toBe(sql.indexOf('FROM'));
      expect(diagnostic.message).toMatch(/between `SELECT` and `FROM`/i);
    });

    it('detects unterminated quotes, identifiers, dollar-quotes, block comments, and unbalanced parens', () => {
      const cases: Array<[string, RegExp, number]> = [
        ["SELECT 1;\nSELECT 'unclosed", /single-quoted/i, 2],
        ['SELECT "unclosed', /double-quoted/i, 1],
        ['SELECT `unclosed', /backtick-quoted/i, 1],
        ['SELECT $tag$unclosed', /dollar-quoted/i, 1],
        ['SELECT 1;\n/* outer /* inner */ still open', /block comment/i, 2],
        ['SELECT (1 + 2;', /Unclosed opening parenthesis/i, 1],
        ['SELECT 1);\nSELECT 2;', /Unexpected closing parenthesis/i, 1],
      ];

      for (const [sql, pattern, expectedLine] of cases) {
        const result = validatePostJobSql(sql);
        expect(result.status, `expected warning for: ${sql}`).toBe('warning');
        const syntax = result.diagnostics.find((d) => d.source === 'syntax');
        expect(syntax, `expected syntax diagnostic for: ${sql}`).toBeDefined();
        expect(syntax?.message).toMatch(pattern);
        expect(syntax?.line).toBe(expectedLine);
      }
    });

    it('flags NUL bytes with exact line and column', () => {
      const sql = 'SELECT 1;\nSELECT \0;';
      const result = validatePostJobSql(sql);
      expect(result.status).toBe('error');
      const nulDiag = result.diagnostics.find((d) => d.source === 'safety');
      expect(nulDiag).toBeDefined();
      expect(nulDiag?.line).toBe(2);
      expect(nulDiag?.column).toBe(8);
      expect(nulDiag?.offset).toBe(sql.indexOf('\0'));
      expect(nulDiag?.message).toMatch(/NUL bytes/i);
    });

    it('flags CLI dot-commands including leading whitespace and BOM', () => {
      const sql = 'SELECT 1;\n  \uFEFF.shell id';
      const result = validatePostJobSql(sql);
      expect(result.status).toBe('error');
      const dotDiag = result.diagnostics.find((d) => d.source === 'safety');
      expect(dotDiag).toBeDefined();
      expect(dotDiag?.line).toBe(2);
      expect(dotDiag?.column).toBe(4);
      expect(dotDiag?.offset).toBe(sql.indexOf('.shell'));
      expect(dotDiag?.message).toMatch(/dot-commands/i);
    });

    it('flags all backend safety blocklist statements including multi-word and EXPLAIN-wrapped heads', () => {
      const blockedCases: Array<[string, string]> = [
        ['ATTACH DATABASE foo AS bar;', 'ATTACH'],
        ["COPY users TO '/tmp/out.csv';", 'COPY'],
        ['INSTALL httpfs;', 'INSTALL'],
        ['FORCE INSTALL httpfs;', 'FORCE INSTALL'],
        ['LOAD httpfs;', 'LOAD'],
        ['SET search_path = public;', 'SET'],
        ['RESET ALL;', 'RESET'],
        ['PRAGMA table_info(users);', 'PRAGMA'],
        ["EXPORT DATABASE '/tmp/export';", 'EXPORT DATABASE'],
        ["IMPORT DATABASE '/tmp/export';", 'IMPORT DATABASE'],
        ["SELECT 1;\nEXPLAIN ANALYZE (FORMAT JSON) COPY users TO '/tmp/x';", 'COPY'],
      ];

      for (const [sql, expectedStmt] of blockedCases) {
        const result = validatePostJobSql(sql);
        expect(result.status, `expected error for: ${sql}`).toBe('error');
        const safety = result.diagnostics.find((d) => d.source === 'safety');
        expect(safety, `expected safety diagnostic for: ${sql}`).toBeDefined();
        expect(safety?.message).toContain(expectedStmt);
      }
    });

    it('does not falsely flag blocked keywords inside comments, string literals, or dollar-quoted strings', () => {
      const sql = [
        '-- COPY users TO stdout;',
        '/* SET role = admin; /* nested PRAGMA */ */',
        'SELECT \'ATTACH DATABASE\', "COPY", $tag$LOAD httpfs; SET x = 1;$tag$;',
      ].join('\n');
      const result = validatePostJobSql(sql);
      expect(result.status).toBe('valid');
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe('validatePostJobSql (ClickHouse dialect parity)', () => {
    it('allows all permitted ClickHouse maintenance statements scoped to the configured database', () => {
      const sql = [
        '-- Refresh materialized views after commit',
        'system refresh view mv_daily;',
        'SYSTEM WAIT VIEW `analytics`.`mv_daily`;',
        '/* mixed case and double quotes */',
        'Refresh Materialized View "analytics"."mv_orders";',
        'OPTIMIZE TABLE analytics.orders FINAL DEDUPLICATE;',
        "OPTIMIZE TABLE orders PARTITION '202601' FINAL;",
        "OPTIMIZE TABLE orders PARTITION ID '202601';",
        'SYSTEM RELOAD DICTIONARY analytics.dict_codes;',
        'SYSTEM RELOAD DICTIONARIES;',
      ].join('\n');

      const result = validatePostJobSql(sql, {
        dialect: 'clickhouse',
        allowedDatabase: 'analytics',
      });
      expect(result.status).toBe('valid');
      expect(result.diagnostics).toEqual([]);
    });

    it('rejects destructive DDL and non-allowlisted statements in ClickHouse mode', () => {
      const blocked = [
        'DROP TABLE IF EXISTS analytics.orders;',
        'TRUNCATE TABLE analytics.orders;',
        'SYSTEM SHUTDOWN;',
        'OPTIMIZE TABLE analytics.orders ON CLUSTER prod FINAL;',
        'SYSTEM REFRESH VIEW mv_a FORMAT TabSeparated;',
        'SELECT 1;',
      ];

      for (const sql of blocked) {
        const result = validatePostJobSql(sql, {
          dialect: 'clickhouse',
          allowedDatabase: 'analytics',
        });
        expect(result.status, `expected error for: ${sql}`).toBe('error');
        expect(result.diagnostics.some((d) => d.source === 'safety')).toBe(true);
      }
    });

    it('rejects ClickHouse external table functions including quoted and commented evasions', () => {
      const payloads = [
        "SELECT * FROM url('http://127.0.0.1:1/marker', 'RawBLOB');",
        "SELECT * FROM `url` /* comment */ ('http://127.0.0.1:1/marker', 'RawBLOB');",
        'SELECT * FROM "s3"(\'https://bucket.example/a.parquet\');',
        "SELECT * FROM remoteSecure('127.0.0.1:9440', 'system', 'tables');",
      ];

      for (const sql of payloads) {
        const result = validatePostJobSql(sql, {
          dialect: 'clickhouse',
          allowedDatabase: 'analytics',
        });
        expect(result.status, `expected error for: ${sql}`).toBe('error');
        expect(result.diagnostics[0]?.message).toMatch(/external table function/i);
      }
    });

    it('enforces ClickHouse database scoping when allowedDatabase is set or null', () => {
      const crossDb = validatePostJobSql('SYSTEM REFRESH VIEW other_db.mv_orders;', {
        dialect: 'clickhouse',
        allowedDatabase: 'analytics',
      });
      expect(crossDb.status).toBe('error');
      expect(crossDb.diagnostics[0]?.message).toMatch(/cross-database reference/i);

      const noConfiguredDb = validatePostJobSql('SYSTEM REFRESH VIEW analytics.mv_orders;', {
        dialect: 'clickhouse',
        allowedDatabase: null,
      });
      expect(noConfiguredDb.status).toBe('error');
      expect(noConfiguredDb.diagnostics[0]?.message).toMatch(
        /requires a configured ClickHouse database/i,
      );

      const unqualifiedOk = validatePostJobSql('SYSTEM REFRESH VIEW mv_orders;', {
        dialect: 'clickhouse',
        allowedDatabase: null,
      });
      expect(unqualifiedOk.status).toBe('valid');
    });

    it('handles ClickHouse backslash and doubled-quote escapes in literals and quoted identifiers', () => {
      const validPartitionEscapes = validatePostJobSql(
        [
          "OPTIMIZE TABLE analytics.orders PARTITION '2026\\'01' FINAL;",
          "OPTIMIZE TABLE analytics.orders PARTITION '2026''01' FINAL;",
        ].join('\n'),
        {
          dialect: 'clickhouse',
          allowedDatabase: 'analytics',
        },
      );
      expect(validPartitionEscapes.status).toBe('valid');
      expect(validPartitionEscapes.diagnostics).toEqual([]);

      const escapedExternalFn = validatePostJobSql(
        "SELECT * FROM `u\\rl`('http://127.0.0.1:1/marker', 'RawBLOB');",
        {
          dialect: 'clickhouse',
          allowedDatabase: 'analytics',
        },
      );
      expect(escapedExternalFn.status).toBe('error');
      expect(escapedExternalFn.diagnostics[0]?.message).toMatch(
        /external table function `url\(\)`/i,
      );

      const escapedDoubleQuotedIdent = validatePostJobSql(
        'SYSTEM REFRESH VIEW "analytics"."mv""bad";',
        {
          dialect: 'clickhouse',
          allowedDatabase: 'analytics',
        },
      );
      expect(escapedDoubleQuotedIdent.status).toBe('error');
      expect(escapedDoubleQuotedIdent.diagnostics[0]?.message).toMatch(/`mv"bad`/);

      const escapedBacktickIdent = validatePostJobSql(
        'SYSTEM REFRESH VIEW `analytics`.`mv\\`bad`;',
        {
          dialect: 'clickhouse',
          allowedDatabase: 'analytics',
        },
      );
      expect(escapedBacktickIdent.status).toBe('error');
      expect(escapedBacktickIdent.diagnostics[0]?.message).toMatch(/`mv`bad`/);
    });

    it('rejects trailing tokens on dictionary, materialized view, and optimize commands with exact coordinates', () => {
      const cases: Array<[string, string, string]> = [
        [
          'SYSTEM RELOAD DICTIONARY analytics.dict_codes FORMAT TabSeparated;',
          'FORMAT',
          'Unexpected trailing tokens in `SYSTEM RELOAD DICTIONARY` statement.',
        ],
        [
          'REFRESH MATERIALIZED VIEW analytics.mv_orders SETTINGS max_threads = 1;',
          'SETTINGS',
          'Unexpected trailing tokens in `REFRESH MATERIALIZED VIEW` statement.',
        ],
        [
          'OPTIMIZE TABLE analytics.orders FINAL EXTRA;',
          'EXTRA',
          'Unexpected trailing tokens in `OPTIMIZE TABLE` statement.',
        ],
      ];

      for (const [sql, trailingToken, expectedMessage] of cases) {
        const result = validatePostJobSql(sql, {
          dialect: 'clickhouse',
          allowedDatabase: 'analytics',
        });
        expect(result.status, `expected error for: ${sql}`).toBe('error');
        expect(result.diagnostics).toHaveLength(1);
        const diag = result.diagnostics[0]!;
        expect(diag.severity).toBe('error');
        expect(diag.source).toBe('safety');
        expect(diag.message).toBe(expectedMessage);
        expect(diag.line).toBe(1);
        expect(diag.offset).toBe(sql.indexOf(trailingToken));
        expect(diag.column).toBe(sql.indexOf(trailingToken) + 1);
      }
    });
  });

  describe('beautifyPostJobSql', () => {
    it('formats valid SQL with uppercase keywords and 2-space indentation idempotently', () => {
      const result = beautifyPostJobSql(
        'select id, name from analytics.orders where active = true and total > 10;',
      );
      expect(result.error).toBeNull();
      expect(result.changed).toBe(true);
      expect(result.formatted).toBe(
        'SELECT\n  id,\n  name\nFROM\n  analytics.orders\nWHERE\n  active = TRUE\n  AND total > 10;',
      );

      // Formatting an already-formatted script must be idempotent.
      const secondPass = beautifyPostJobSql(result.formatted);
      expect(secondPass.error).toBeNull();
      expect(secondPass.changed).toBe(false);
      expect(secondPass.formatted).toBe(result.formatted);
    });

    it('formats ClickHouse maintenance statements and preserves comments and string literals', () => {
      const input =
        "-- keep 'select' comment\nsystem refresh view analytics.mv_orders; optimize table analytics.orders partition '202601' final;";
      const result = beautifyPostJobSql(input);
      expect(result.error).toBeNull();
      expect(result.changed).toBe(true);
      expect(result.formatted).toBe(
        "-- keep 'select' comment\nSYSTEM REFRESH VIEW analytics.mv_orders;\n\nOPTIMIZE TABLE analytics.orders PARTITION '202601' FINAL;",
      );
    });

    it('returns unchanged result for empty SQL', () => {
      expect(beautifyPostJobSql('   ')).toEqual({
        formatted: '   ',
        changed: false,
        error: null,
      });
    });

    it('returns original text and a line/column error location when malformed SQL blocks formatting', () => {
      const malformed = "SELECT 1;\nSELECT 'unclosed string";
      const result = beautifyPostJobSql(malformed);
      expect(result.formatted).toBe(malformed);
      expect(result.changed).toBe(false);
      expect(result.error).not.toBeNull();
      expect(result.error?.source).toBe('formatter');
      expect(result.error?.line).toBe(2);
      expect(result.error?.column).toBe(8);
      expect(result.error?.offset).toBe(malformed.indexOf("'unclosed"));
      expect(result.error?.message).not.toContain('\n');
    });

    it('preserves raw quote slices without backslash escaping and trims trailing spaces on line comments', () => {
      const input = "-- note with trailing spaces   \nselect 'foo\\', 'it''s', $tag$select 1$tag$;";
      const result = beautifyPostJobSql(input);
      expect(result.error).toBeNull();
      expect(result.changed).toBe(true);
      expect(result.formatted).toBe(
        "-- note with trailing spaces\nSELECT\n  'foo\\',\n  'it''s',\n  $tag$select 1$tag$;",
      );
    });
  });
});
