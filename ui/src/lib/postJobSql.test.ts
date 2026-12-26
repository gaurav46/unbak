import { describe, expect, it } from 'vitest';
import { beautifyPostJobSql, lineColumnToOffset, validatePostJobSql } from './postJobSql';

describe('postJobSql', () => {
  describe('lineColumnToOffset', () => {
    it('maps 1-based line and column coordinates to 0-based string offsets', () => {
      const sql = 'SELECT 1;\nSELECT 2;\nSELECT 3;';
      expect(lineColumnToOffset(sql, 1, 1)).toBe(0);
      expect(lineColumnToOffset(sql, 1, 8)).toBe(7);
      expect(lineColumnToOffset(sql, 2, 1)).toBe(10);
      expect(lineColumnToOffset(sql, 2, 8)).toBe(17);
      expect(lineColumnToOffset(sql, 3, 1)).toBe(20);
      // Clamps beyond line end or script length
      expect(lineColumnToOffset(sql, 2, 999)).toBe(19);
      expect(lineColumnToOffset(sql, 99, 1)).toBe(sql.length);
    });
  });

  describe('validatePostJobSql', () => {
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

    it('accepts comment-only SQL without spurious parser errors', () => {
      const result = validatePostJobSql('-- Only a comment\n/* Nested /* block */ comment */');
      expect(result.status).toBe('valid');
      expect(result.diagnostics).toEqual([]);
    });

    it('extracts 1-based line, column, and offset for SQL syntax warnings', () => {
      const sql = 'SELECT 1;\nSELECT FROM broken_table;';
      const result = validatePostJobSql(sql);
      expect(result.status).toBe('warning');
      expect(result.diagnostics).toHaveLength(1);
      const diagnostic = result.diagnostics[0]!;
      expect(diagnostic.severity).toBe('warning');
      expect(diagnostic.source).toBe('syntax');
      expect(diagnostic.line).toBe(2);
      expect(diagnostic.column).toBeGreaterThanOrEqual(1);
      expect(diagnostic.offset).toBeGreaterThanOrEqual('SELECT 1;\n'.length);
      expect(diagnostic.message.length).toBeGreaterThan(0);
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
      const safetyDiagnostics = result.diagnostics.filter((d) => d.source === 'safety');
      expect(safetyDiagnostics).toEqual([]);
    });
  });

  describe('beautifyPostJobSql', () => {
    it('formats valid SQL with uppercase keywords and 2-space indentation', () => {
      const result = beautifyPostJobSql(
        'select id, name from analytics.orders where active = true;',
      );
      expect(result.error).toBeNull();
      expect(result.changed).toBe(true);
      expect(result.formatted).toBe(
        'SELECT\n  id,\n  name\nFROM\n  analytics.orders\nWHERE\n  active = TRUE;',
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
      expect(result.error?.column).toBeGreaterThanOrEqual(1);
      expect(result.error?.offset).toBeGreaterThanOrEqual('SELECT 1;\n'.length);
      // Should be a concise single-line message, not a raw multi-line grammar trace
      expect(result.error?.message).not.toContain('\n');
    });
  });
});
