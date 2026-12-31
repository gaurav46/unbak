import { describe, expect, it } from 'vitest';
import { extractRlikePatterns, predicateContainsRlike, validateRowPredicate } from './rowPredicate';

describe('validateRowPredicate', () => {
  it('accepts valid RowPredicate expressions and extracts referenced columns', () => {
    const res = validateRowPredicate(
      "status = 'active' AND region_code IN ('US', 'CA') AND (amount >= 10.5 OR deleted_at IS NULL)",
      ['status', 'region_code', 'amount', 'deleted_at'],
      'public.orders',
    );
    expect(res).toEqual({
      ok: true,
      referencedColumns: ['status', 'region_code', 'amount', 'deleted_at'],
    });
  });

  it('supports NOT, NOT IN, RLIKE, booleans, negative numbers, and escaped quotes', () => {
    const res = validateRowPredicate(
      "NOT (is_internal = true) AND note != 'o''brien' AND code NOT IN ('X', 'Y') AND delta > -5 AND tag RLIKE '^[a-z]+$'",
    );
    expect(res.ok).toBe(true);
  });

  it('accepts Rust inline regex flags locally instead of rejecting via JS RegExp', () => {
    const res = validateRowPredicate("status RLIKE '(?i)^active$'", ['status'], 'public.orders');
    expect(res).toEqual({
      ok: true,
      referencedColumns: ['status'],
    });
  });

  it('still requires a single-quoted string literal after RLIKE', () => {
    const res = validateRowPredicate('status RLIKE 123', ['status'], 'public.orders');
    expect(res).toEqual({
      ok: false,
      error: 'RLIKE on "status" requires a single-quoted regex string literal.',
    });
  });

  it('rejects unknown columns with an actionable error message', () => {
    const res = validateRowPredicate(
      "status = 'active' AND ghost_col = 1",
      ['status', 'region_code'],
      'public.orders',
    );
    expect(res).toEqual({
      ok: false,
      error: 'Unknown column "ghost_col" in public.orders.',
    });
  });

  it('rejects syntax errors, empty predicates, and SQL injection attempts', () => {
    expect(validateRowPredicate('   ').ok).toBe(false);
    expect(validateRowPredicate('status === 1').ok).toBe(false);
    expect(validateRowPredicate("status = 'unterminated").ok).toBe(false);
    expect(validateRowPredicate("status = 'active'; DROP TABLE orders").ok).toBe(false);
    expect(validateRowPredicate('status = (SELECT max(status) FROM orders)').ok).toBe(false);
    expect(validateRowPredicate('status IN ()').ok).toBe(false);
  });
});

describe('predicateContainsRlike & extractRlikePatterns', () => {
  it('detects RLIKE operators case-insensitively and ignores RLIKE inside string literals', () => {
    expect(predicateContainsRlike("status RLIKE '(?i)^active$'")).toBe(true);
    expect(predicateContainsRlike("status rlike '^foo$'")).toBe(true);
    expect(predicateContainsRlike("status = 'RLIKE'")).toBe(false);
    expect(predicateContainsRlike("status = 'active'")).toBe(false);
    expect(predicateContainsRlike('   ')).toBe(false);
  });

  it('extracts all RLIKE pattern strings from valid predicates', () => {
    expect(extractRlikePatterns("status RLIKE '(?i)^active$' AND tag RLIKE '^[a-z]+$'")).toEqual([
      '(?i)^active$',
      '^[a-z]+$',
    ]);
    expect(extractRlikePatterns("status = 'active'")).toEqual([]);
  });
});
