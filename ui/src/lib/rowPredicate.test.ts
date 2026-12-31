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
});
