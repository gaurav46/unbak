import { describe, expect, it } from 'vitest';
import type { CatalogColumn, PolicyColumnRule } from '../api/types';
import {
  isNumericColumnType,
  parseAlgebraicExpression,
  validateAlgebraicExpression,
  validateCrossTableSumConfig,
} from './algebraicParser';

describe('isNumericColumnType', () => {
  it('recognizes integer, float, and decimal types', () => {
    expect(isNumericColumnType('Int64')).toBe(true);
    expect(isNumericColumnType('BIGINT')).toBe(true);
    expect(isNumericColumnType('Float64')).toBe(true);
    expect(isNumericColumnType('DECIMAL(18, 2)')).toBe(true);
    expect(isNumericColumnType('numeric(12,2)')).toBe(true);
    expect(isNumericColumnType('Utf8')).toBe(false);
    expect(isNumericColumnType('TEXT')).toBe(false);
    expect(isNumericColumnType('timestamp')).toBe(false);
    expect(isNumericColumnType(null)).toBe(false);
  });
});

describe('parseAlgebraicExpression', () => {
  it('parses valid arithmetic expressions and extracts unique sibling column names', () => {
    const res = parseAlgebraicExpression('(subtotal + tax) * 1.05 - discount + subtotal');
    expect(res).toEqual({
      ok: true,
      referencedColumns: ['subtotal', 'tax', 'discount'],
    });
  });

  it('rejects empty expressions, unbalanced parens, and invalid tokens', () => {
    expect(parseAlgebraicExpression('   ').ok).toBe(false);
    expect(parseAlgebraicExpression('(subtotal + tax').ok).toBe(false);
    expect(parseAlgebraicExpression('subtotal + $bad').ok).toBe(false);
    expect(parseAlgebraicExpression('subtotal + ').ok).toBe(false);
  });
});

describe('validateAlgebraicExpression', () => {
  const columns: PolicyColumnRule[] = [
    { column: 'subtotal', action: 'noise', classification: 'pii' },
    { column: 'tax', action: 'noise', classification: 'pii' },
    { column: 'total', action: 'algebraic', classification: 'pii' },
    { column: 'notes', action: 'redact', classification: 'public' },
    { column: 'dropped_col', action: 'drop', classification: 'public' },
    { column: 'raw_secret', action: 'keep', classification: 'secret' },
  ];

  const catalogCols = new Map<string, CatalogColumn>([
    [
      'subtotal',
      {
        id: 'c1',
        ordinal: 0,
        name: 'subtotal',
        logical_type: 'Decimal(18,2)',
        native_type: 'DECIMAL(18,2)',
        nullable: false,
        is_primary_key: false,
      },
    ],
    [
      'tax',
      {
        id: 'c2',
        ordinal: 1,
        name: 'tax',
        logical_type: 'Decimal(18,2)',
        native_type: 'DECIMAL(18,2)',
        nullable: false,
        is_primary_key: false,
      },
    ],
    [
      'total',
      {
        id: 'c3',
        ordinal: 2,
        name: 'total',
        logical_type: 'Decimal(18,2)',
        native_type: 'DECIMAL(18,2)',
        nullable: false,
        is_primary_key: false,
      },
    ],
    [
      'notes',
      {
        id: 'c4',
        ordinal: 3,
        name: 'notes',
        logical_type: 'Utf8',
        native_type: 'TEXT',
        nullable: true,
        is_primary_key: false,
      },
    ],
  ]);

  it('accepts valid formulas referencing masked numeric siblings', () => {
    const res = validateAlgebraicExpression('subtotal + tax', {
      targetColumn: 'total',
      tableColumns: columns,
      catalogColumns: catalogCols,
      environment: 'lower-env',
    });
    expect(res.valid).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.referencedColumns).toEqual(['subtotal', 'tax']);
  });

  it('rejects self-reference, non-numeric columns, dropped columns, and lower-env leaks', () => {
    const selfRes = validateAlgebraicExpression('total + 1', {
      targetColumn: 'total',
      tableColumns: columns,
      catalogColumns: catalogCols,
      environment: 'lower-env',
    });
    expect(selfRes.valid).toBe(false);
    expect(selfRes.errors[0]).toContain('self-cycle');

    const nonNumRes = validateAlgebraicExpression('subtotal + notes', {
      targetColumn: 'total',
      tableColumns: columns,
      catalogColumns: catalogCols,
      environment: 'lower-env',
    });
    expect(nonNumRes.valid).toBe(false);
    expect(nonNumRes.errors[0]).toContain('non-numeric');

    const dropRes = validateAlgebraicExpression('subtotal + dropped_col', {
      targetColumn: 'total',
      tableColumns: columns,
      catalogColumns: catalogCols,
      environment: 'lower-env',
    });
    expect(dropRes.valid).toBe(false);
    expect(dropRes.errors[0]).toContain('dropped');

    const leakRes = validateAlgebraicExpression('subtotal + raw_secret', {
      targetColumn: 'total',
      tableColumns: columns,
      catalogColumns: catalogCols,
      environment: 'lower-env',
    });
    expect(leakRes.valid).toBe(false);
    expect(leakRes.errors[0]).toContain('Lower-env guardrail');
  });

  it('detects indirect cycles across sibling algebraic columns', () => {
    const cyclicCols: PolicyColumnRule[] = [
      { column: 'a', action: 'algebraic', transform_params: { expression: 'b + 1' } },
      { column: 'b', action: 'algebraic', transform_params: { expression: 'a + 1' } },
    ];
    const res = validateAlgebraicExpression('b + 1', {
      targetColumn: 'a',
      tableColumns: cyclicCols,
      environment: 'prod-analytics',
    });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes('Cyclic'))).toBe(true);
  });
});

describe('validateCrossTableSumConfig', () => {
  it('validates required join and child column fields', () => {
    const parentTable = {
      schema_name: 'dbo',
      table_name: 'customers',
      columns: [
        { column: 'customer_id', action: 'keep' as const },
        { column: 'total_sales', action: 'cross_table_sum' as const },
      ],
    };
    const childTable = {
      schema_name: 'dbo',
      table_name: 'transactions',
      columns: [
        { column: 'tx_id', action: 'keep' as const },
        { column: 'customer_id', action: 'keep' as const },
        { column: 'amount', action: 'noise' as const },
      ],
    };
    const ok = validateCrossTableSumConfig(
      {
        child_table: 'dbo.transactions',
        child_column: 'amount',
        child_key_columns: ['customer_id'],
        parent_key_columns: ['customer_id'],
        foreign_key_name: 'fk_tx_customers',
      },
      {
        parentTable,
        targetColumn: 'total_sales',
        allTables: [parentTable, childTable],
        environment: 'lower-env',
      },
    );
    expect(ok.valid).toBe(true);

    const missing = validateCrossTableSumConfig(
      {},
      {
        parentTable,
        targetColumn: 'total_sales',
        allTables: [parentTable, childTable],
        environment: 'lower-env',
      },
    );
    expect(missing.valid).toBe(false);
    expect(missing.errors.length).toBeGreaterThanOrEqual(3);
  });
});
