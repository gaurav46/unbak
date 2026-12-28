import { describe, expect, it } from 'vitest';
import type {
  CatalogColumn,
  CatalogTable,
  PolicyColumnRule,
  PolicyTableRule,
  PolicyVirtualForeignKey,
} from '../api/types';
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
    expect(isNumericColumnType('u_int8')).toBe(true);
    expect(isNumericColumnType('u_int16')).toBe(false);
    expect(isNumericColumnType('u_int32')).toBe(false);
    expect(isNumericColumnType('u_int64')).toBe(false);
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

  const makeCatalog = (): Map<string, CatalogTable> =>
    new Map([
      [
        'dbo.customers',
        {
          id: 'tbl-cust',
          schema_name: 'dbo',
          table_name: 'customers',
          primary_key: ['customer_id'],
          foreign_keys: [],
          columns: [
            {
              id: 'c1',
              ordinal: 0,
              name: 'customer_id',
              logical_type: 'Int64',
              native_type: 'BIGINT',
              nullable: false,
              is_primary_key: true,
            },
            {
              id: 'c2',
              ordinal: 1,
              name: 'total_sales',
              logical_type: 'Decimal(12,2)',
              native_type: 'DECIMAL(12,2)',
              nullable: false,
              is_primary_key: false,
            },
            {
              id: 'c3',
              ordinal: 2,
              name: 'customer_name',
              logical_type: 'Utf8',
              native_type: 'NVARCHAR(200)',
              nullable: false,
              is_primary_key: false,
            },
          ],
        },
      ],
      [
        'dbo.transactions',
        {
          id: 'tbl-tx',
          schema_name: 'dbo',
          table_name: 'transactions',
          primary_key: ['tx_id'],
          foreign_keys: [
            {
              constraint_name: 'fk_tx_customers',
              columns: ['customer_id'],
              referenced_schema: 'dbo',
              referenced_table: 'customers',
              referenced_columns: ['customer_id'],
            },
          ],
          columns: [
            {
              id: 't1',
              ordinal: 0,
              name: 'tx_id',
              logical_type: 'Int64',
              native_type: 'BIGINT',
              nullable: false,
              is_primary_key: true,
            },
            {
              id: 't2',
              ordinal: 1,
              name: 'customer_id',
              logical_type: 'Int64',
              native_type: 'BIGINT',
              nullable: false,
              is_primary_key: false,
            },
            {
              id: 't3',
              ordinal: 2,
              name: 'amount',
              logical_type: 'Decimal(12,2)',
              native_type: 'DECIMAL(12,2)',
              nullable: false,
              is_primary_key: false,
            },
            {
              id: 't4',
              ordinal: 3,
              name: 'amount_text',
              logical_type: 'Utf8',
              native_type: 'VARCHAR(32)',
              nullable: false,
              is_primary_key: false,
            },
            {
              id: 't5',
              ordinal: 4,
              name: 'phi_amount',
              logical_type: 'Decimal(12,2)',
              native_type: 'DECIMAL(12,2)',
              nullable: false,
              is_primary_key: false,
              classification_label: 'phi.direct',
            },
          ],
        },
      ],
    ]);

  const baseParent: PolicyTableRule = {
    schema_name: 'dbo',
    table_name: 'customers',
    columns: [
      { column: 'customer_id', action: 'keep' },
      { column: 'total_sales', action: 'cross_table_sum' },
      { column: 'customer_name', action: 'cross_table_sum' },
    ],
  };

  const baseChild: PolicyTableRule = {
    schema_name: 'dbo',
    table_name: 'transactions',
    columns: [
      { column: 'tx_id', action: 'keep' },
      { column: 'customer_id', action: 'keep' },
      { column: 'amount', action: 'noise' },
      { column: 'amount_text', action: 'cast', transform_params: { target_type: 'int64' } },
      { column: 'phi_amount', action: 'random_number' },
    ],
  };

  it('rejects excluded child tables and non-emitting child table modes', () => {
    const catalogTables = makeCatalog();
    const excluded = validateCrossTableSumConfig(
      {
        child_table: 'dbo.transactions',
        child_column: 'amount',
        child_key_columns: ['customer_id'],
        parent_key_columns: ['customer_id'],
        foreign_key_name: 'fk_tx_customers',
      },
      {
        parentTable: baseParent,
        targetColumn: 'total_sales',
        allTables: [baseParent],
        catalogTables,
        environment: 'prod-analytics',
      },
    );
    expect(excluded.valid).toBe(false);
    expect(excluded.errors.some((e) => e.includes('not allow-listed'))).toBe(true);

    for (const mode of ['truncate', 'preserve_destination'] as const) {
      const nonEmitting = validateCrossTableSumConfig(
        {
          child_table: 'dbo.transactions',
          child_column: 'amount',
          child_key_columns: ['customer_id'],
          parent_key_columns: ['customer_id'],
          foreign_key_name: 'fk_tx_customers',
        },
        {
          parentTable: baseParent,
          targetColumn: 'total_sales',
          allTables: [baseParent, { ...baseChild, mode }],
          catalogTables,
          environment: 'prod-analytics',
        },
      );
      expect(nonEmitting.valid).toBe(false);
      expect(nonEmitting.errors.some((e) => e.includes('does not emit rows'))).toBe(true);
    }
  });

  it('rejects non-allow-listed child columns, dropped columns, non-numeric cast outputs, and non-numeric parent targets', () => {
    const catalogTables = makeCatalog();

    // Child column absent from childPolicy.columns
    const unlistedChild: PolicyTableRule = {
      ...baseChild,
      columns: baseChild.columns.filter((c) => c.column !== 'amount'),
    };
    const unlistedRes = validateCrossTableSumConfig(
      {
        child_table: 'dbo.transactions',
        child_column: 'amount',
        child_key_columns: ['customer_id'],
        parent_key_columns: ['customer_id'],
        foreign_key_name: 'fk_tx_customers',
      },
      {
        parentTable: baseParent,
        targetColumn: 'total_sales',
        allTables: [baseParent, unlistedChild],
        catalogTables,
        environment: 'prod-analytics',
      },
    );
    expect(unlistedRes.valid).toBe(false);
    expect(unlistedRes.errors.some((e) => e.includes('not allow-listed'))).toBe(true);

    // Numeric column cast to utf8 is rejected
    const castToTextChild: PolicyTableRule = {
      ...baseChild,
      columns: baseChild.columns.map((c) =>
        c.column === 'amount'
          ? { ...c, action: 'cast' as const, transform_params: { target_type: 'utf8' as const } }
          : c,
      ),
    };
    const castToTextRes = validateCrossTableSumConfig(
      {
        child_table: 'dbo.transactions',
        child_column: 'amount',
        child_key_columns: ['customer_id'],
        parent_key_columns: ['customer_id'],
        foreign_key_name: 'fk_tx_customers',
      },
      {
        parentTable: baseParent,
        targetColumn: 'total_sales',
        allTables: [baseParent, castToTextChild],
        catalogTables,
        environment: 'prod-analytics',
      },
    );
    expect(castToTextRes.valid).toBe(false);
    expect(castToTextRes.errors.some((e) => e.includes('non-numeric'))).toBe(true);

    // String column cast to numeric (int64, u_int8, decimal) is accepted
    const castToIntRes = validateCrossTableSumConfig(
      {
        child_table: 'dbo.transactions',
        child_column: 'amount_text',
        child_key_columns: ['customer_id'],
        parent_key_columns: ['customer_id'],
        foreign_key_name: 'fk_tx_customers',
      },
      {
        parentTable: baseParent,
        targetColumn: 'total_sales',
        allTables: [baseParent, baseChild],
        catalogTables,
        environment: 'prod-analytics',
      },
    );
    expect(castToIntRes.valid).toBe(true);

    const castToDecimalChild: PolicyTableRule = {
      ...baseChild,
      columns: baseChild.columns.map((c) =>
        c.column === 'amount_text'
          ? {
              ...c,
              action: 'cast' as const,
              transform_params: { target_type: { decimal: { precision: 12, scale: 2 } } },
            }
          : c,
      ),
    };
    expect(
      validateCrossTableSumConfig(
        {
          child_table: 'dbo.transactions',
          child_column: 'amount_text',
          child_key_columns: ['customer_id'],
          parent_key_columns: ['customer_id'],
          foreign_key_name: 'fk_tx_customers',
        },
        {
          parentTable: baseParent,
          targetColumn: 'total_sales',
          allTables: [baseParent, castToDecimalChild],
          catalogTables,
          environment: 'prod-analytics',
        },
      ).valid,
    ).toBe(true);

    // Non-numeric parent target column is rejected
    const nonNumericTarget = validateCrossTableSumConfig(
      {
        child_table: 'dbo.transactions',
        child_column: 'amount',
        child_key_columns: ['customer_id'],
        parent_key_columns: ['customer_id'],
        foreign_key_name: 'fk_tx_customers',
      },
      {
        parentTable: baseParent,
        targetColumn: 'customer_name',
        allTables: [baseParent, baseChild],
        catalogTables,
        environment: 'prod-analytics',
      },
    );
    expect(nonNumericTarget.valid).toBe(false);
    expect(nonNumericTarget.errors.some((e) => e.includes('Target column "customer_name"'))).toBe(
      true,
    );
  });

  it('enforces full lower-env guardrails across catalog labels, forbidden actions, nested params, and conditional row rules', () => {
    const catalogTables = makeCatalog();

    // Forbidden action (`noise`) on catalog-classified `phi.direct` column even when policy classification is unset
    const noisePhiChild: PolicyTableRule = {
      ...baseChild,
      columns: baseChild.columns.map((c) =>
        c.column === 'phi_amount' ? { column: 'phi_amount', action: 'noise' as const } : c,
      ),
    };
    const noisePhiRes = validateCrossTableSumConfig(
      {
        child_table: 'dbo.transactions',
        child_column: 'phi_amount',
        child_key_columns: ['customer_id'],
        parent_key_columns: ['customer_id'],
        foreign_key_name: 'fk_tx_customers',
      },
      {
        parentTable: baseParent,
        targetColumn: 'total_sales',
        allTables: [baseParent, noisePhiChild],
        catalogTables,
        environment: 'lower-env',
      },
    );
    expect(noisePhiRes.valid).toBe(false);
    expect(noisePhiRes.errors.some((e) => e.includes('Lower-env guardrail'))).toBe(true);

    // Nested param violation (`redact` with keep_last > 4 on phi.direct)
    const redactKeepLastChild: PolicyTableRule = {
      ...baseChild,
      columns: baseChild.columns.map((c) =>
        c.column === 'phi_amount'
          ? {
              column: 'phi_amount',
              action: 'redact' as const,
              transform_params: { keep_last: 6 },
            }
          : c,
      ),
    };
    const redactRes = validateCrossTableSumConfig(
      {
        child_table: 'dbo.transactions',
        child_column: 'phi_amount',
        child_key_columns: ['customer_id'],
        parent_key_columns: ['customer_id'],
        foreign_key_name: 'fk_tx_customers',
      },
      {
        parentTable: baseParent,
        targetColumn: 'total_sales',
        allTables: [baseParent, redactKeepLastChild],
        catalogTables,
        environment: 'lower-env',
      },
    );
    expect(redactRes.valid).toBe(false);
    expect(redactRes.errors.some((e) => e.includes('keep_last'))).toBe(true);

    // Conditional row rule override violating lower-env guardrail on safe base column rule
    const rowRuleChild: PolicyTableRule = {
      ...baseChild,
      rows: [
        {
          when: 'customer_id > 0',
          column_overrides: {
            phi_amount: { action: 'noise' },
          },
        },
      ],
    };
    const rowRuleRes = validateCrossTableSumConfig(
      {
        child_table: 'dbo.transactions',
        child_column: 'phi_amount',
        child_key_columns: ['customer_id'],
        parent_key_columns: ['customer_id'],
        foreign_key_name: 'fk_tx_customers',
      },
      {
        parentTable: baseParent,
        targetColumn: 'total_sales',
        allTables: [baseParent, rowRuleChild],
        catalogTables,
        environment: 'lower-env',
      },
    );
    expect(rowRuleRes.valid).toBe(false);
    expect(rowRuleRes.errors.some((e) => e.includes('conditional row rule'))).toBe(true);
  });

  it('detects multi-table cross_table_sum cycles and reports the full cycle path', () => {
    const catalogTables = makeCatalog();
    // transactions -> customers already exists; drafting customers -> transactions creates A -> B -> A
    const cyclicChild: PolicyTableRule = {
      ...baseChild,
      columns: [
        ...baseChild.columns,
        {
          column: 'tx_id',
          action: 'cross_table_sum',
          transform_params: {
            child_table: 'dbo.customers',
            child_column: 'total_sales',
            child_key_columns: ['customer_id'],
            parent_key_columns: ['customer_id'],
          },
        },
      ],
    };
    const cycleRes = validateCrossTableSumConfig(
      {
        child_table: 'dbo.transactions',
        child_column: 'amount',
        child_key_columns: ['customer_id'],
        parent_key_columns: ['customer_id'],
        foreign_key_name: 'fk_tx_customers',
      },
      {
        parentTable: baseParent,
        targetColumn: 'total_sales',
        allTables: [baseParent, cyclicChild],
        catalogTables,
        environment: 'prod-analytics',
      },
    );
    expect(cycleRes.valid).toBe(false);
    expect(
      cycleRes.errors.some((e) => e.includes('dbo.customers -> dbo.transactions -> dbo.customers')),
    ).toBe(true);
  });

  it('validates key column existence and physical/virtual foreign_key_name matching', () => {
    const catalogTables = makeCatalog();
    const vfk: PolicyVirtualForeignKey = {
      name: 'vfk_tx_customers',
      child_schema: 'dbo',
      child_table: 'transactions',
      child_columns: ['customer_id'],
      parent_schema: 'dbo',
      parent_table: 'customers',
      parent_columns: ['customer_id'],
    };

    const badKeys = validateCrossTableSumConfig(
      {
        child_table: 'dbo.transactions',
        child_column: 'amount',
        child_key_columns: ['missing_child_key'],
        parent_key_columns: ['missing_parent_key'],
        foreign_key_name: 'fk_tx_customers',
      },
      {
        parentTable: baseParent,
        targetColumn: 'total_sales',
        allTables: [baseParent, baseChild],
        catalogTables,
        environment: 'prod-analytics',
      },
    );
    expect(badKeys.valid).toBe(false);
    expect(badKeys.errors.some((e) => e.includes('Child key column'))).toBe(true);
    expect(badKeys.errors.some((e) => e.includes('Parent key column'))).toBe(true);

    const unknownFk = validateCrossTableSumConfig(
      {
        child_table: 'dbo.transactions',
        child_column: 'amount',
        child_key_columns: ['customer_id'],
        parent_key_columns: ['customer_id'],
        foreign_key_name: 'fk_does_not_exist',
      },
      {
        parentTable: baseParent,
        targetColumn: 'total_sales',
        allTables: [baseParent, baseChild],
        catalogTables,
        virtualForeignKeys: [vfk],
        environment: 'prod-analytics',
      },
    );
    expect(unknownFk.valid).toBe(false);
    expect(unknownFk.errors.some((e) => e.includes('Foreign key "fk_does_not_exist"'))).toBe(true);

    const matchingVfk = validateCrossTableSumConfig(
      {
        child_table: 'dbo.transactions',
        child_column: 'amount',
        child_key_columns: ['customer_id'],
        parent_key_columns: ['customer_id'],
        foreign_key_name: 'vfk_tx_customers',
      },
      {
        parentTable: baseParent,
        targetColumn: 'total_sales',
        allTables: [baseParent, baseChild],
        catalogTables,
        virtualForeignKeys: [vfk],
        environment: 'prod-analytics',
      },
    );
    expect(matchingVfk.valid).toBe(true);
  });
});
