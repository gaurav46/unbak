import { describe, expect, it } from 'vitest';
import { validateRowPredicate } from './rowPredicate';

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

  it('matches Rust RowPredicate parity for quoted identifiers, i64 bounds, ASCII whitespace, depth, and RLIKE dialect', () => {
    // Double-quoted identifiers with escaped quotes.
    expect(
      validateRowPredicate('"order status" = \'open\' AND "a""b" > 0', ['order status', 'a"b']),
    ).toEqual({ ok: true, referencedColumns: ['order status', 'a"b'] });
    expect(validateRowPredicate('"" = 1').ok).toBe(false);
    expect(validateRowPredicate('"unterminated = 1').ok).toBe(false);

    // i64 bounds and malformed numbers.
    expect(validateRowPredicate('id = 9223372036854775807').ok).toBe(true);
    expect(validateRowPredicate('id = -9223372036854775808').ok).toBe(true);
    expect(validateRowPredicate('id = 9223372036854775808').ok).toBe(false);
    expect(validateRowPredicate('id = -9223372036854775809').ok).toBe(false);
    expect(validateRowPredicate('amount = 1.').ok).toBe(false);
    expect(validateRowPredicate('amount = -').ok).toBe(false);

    // Non-ASCII whitespace (e.g. NBSP) is rejected like Rust's is_ascii_whitespace.
    expect(validateRowPredicate("status\u00A0=\u00A0'active'").ok).toBe(false);

    // Depth accounting matches Rust's parse_or -> parse_and -> parse_not -> parse_primary (+4 per paren).
    const okParens = `${'('.repeat(15)}status = 'a'${')'.repeat(15)}`;
    const tooDeepParens = `${'('.repeat(16)}status = 'a'${')'.repeat(16)}`;
    expect(validateRowPredicate(okParens).ok).toBe(true);
    expect(validateRowPredicate(tooDeepParens).ok).toBe(false);

    // RLIKE supports Rust inline flags and rejects look-around / backreferences.
    expect(validateRowPredicate("tag RLIKE '(?i)^abc$'").ok).toBe(true);
    expect(validateRowPredicate("tag RLIKE '(?i:abc)def'").ok).toBe(true);
    expect(validateRowPredicate("tag RLIKE '(?=foo)bar'").ok).toBe(false);
    expect(validateRowPredicate("tag RLIKE '(a)\\1'").ok).toBe(false);
  });
});
