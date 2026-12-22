import { describe, expect, it } from 'vitest';
import type { CatalogTable, PolicySubsettingConfig, PolicyTableRule } from '../api/types';
import { buildSubsetGraphPreview } from './subsetGraph';

function makeCatalogTable(
  schema_name: string,
  table_name: string,
  foreign_keys: CatalogTable['foreign_keys'] = [],
): CatalogTable {
  return {
    id: `${schema_name}.${table_name}`,
    schema_name,
    table_name,
    description: null,
    estimated_rows: 100,
    estimated_bytes: 1024,
    primary_key: ['id'],
    foreign_keys,
    columns: [],
  };
}

function makeTableRule(
  schema_name: string,
  table_name: string,
  mode: PolicyTableRule['mode'] = 'de_identify',
): PolicyTableRule {
  return {
    schema_name,
    table_name,
    mode,
    columns: [{ column: 'id', action: 'keep', classification: 'public' }],
    rows: [],
  };
}

describe('buildSubsetGraphPreview', () => {
  const catalog: CatalogTable[] = [
    makeCatalogTable('dbo', 'customers'),
    makeCatalogTable('dbo', 'products'),
    makeCatalogTable('dbo', 'orders', [
      {
        constraint_name: 'fk_orders_customers',
        columns: ['customer_id'],
        referenced_schema: 'dbo',
        referenced_table: 'customers',
        referenced_columns: ['customer_id'],
      },
    ]),
    makeCatalogTable('dbo', 'order_items', [
      {
        constraint_name: 'fk_items_orders',
        columns: ['order_id'],
        referenced_schema: 'dbo',
        referenced_table: 'orders',
        referenced_columns: ['order_id'],
      },
      {
        constraint_name: 'fk_items_products',
        columns: ['product_id'],
        referenced_schema: 'dbo',
        referenced_table: 'products',
        referenced_columns: ['product_id'],
      },
    ]),
    makeCatalogTable('dbo', 'audit_logs'),
  ];

  const tables: PolicyTableRule[] = [
    makeTableRule('dbo', 'customers'),
    makeTableRule('dbo', 'orders'),
    makeTableRule('dbo', 'order_items'),
    makeTableRule('dbo', 'products'),
    makeTableRule('dbo', 'audit_logs', 'truncate'),
  ];

  it('computes topological waves for full and referenced_only lookup modes', () => {
    const subFull: PolicySubsettingConfig = {
      target_schema: 'dbo',
      target_table: 'customers',
      sample_percent: 10,
      seed_ref: 'seed-1',
      lookup_mode: 'full',
      cycle_break_edges: [],
    };
    const fullPreview = buildSubsetGraphPreview(tables, catalog, subFull);
    expect(fullPreview.valid).toBe(true);
    expect(fullPreview.waves.map((w) => w.steps.map((s) => s.table))).toEqual([
      ['dbo.audit_logs', 'dbo.customers', 'dbo.products'],
      ['dbo.orders'],
      ['dbo.order_items'],
    ]);

    const refPreview = buildSubsetGraphPreview(tables, catalog, {
      ...subFull,
      lookup_mode: 'referenced_only',
    });
    expect(refPreview.valid).toBe(true);
    expect(refPreview.waves.map((w) => w.steps.map((s) => s.table))).toEqual([
      ['dbo.audit_logs', 'dbo.customers'],
      ['dbo.orders'],
      ['dbo.order_items'],
      ['dbo.products'],
    ]);
    expect(refPreview.waves[3]?.steps[0]?.role).toBe('upstream_lookup');
  });

  it('detects cyclic foreign keys and resolves them when a cycle-breaking edge is marked', () => {
    const cyclicCatalog: CatalogTable[] = [
      makeCatalogTable('dbo', 'alpha', [
        {
          constraint_name: 'fk_alpha_beta',
          columns: ['beta_id'],
          referenced_schema: 'dbo',
          referenced_table: 'beta',
          referenced_columns: ['id'],
        },
      ]),
      makeCatalogTable('dbo', 'beta', [
        {
          constraint_name: 'fk_beta_alpha',
          columns: ['alpha_id'],
          referenced_schema: 'dbo',
          referenced_table: 'alpha',
          referenced_columns: ['id'],
        },
      ]),
    ];
    const cyclicTables = [makeTableRule('dbo', 'alpha'), makeTableRule('dbo', 'beta')];

    const unresolved = buildSubsetGraphPreview(cyclicTables, cyclicCatalog, {
      target_schema: 'dbo',
      target_table: 'alpha',
      sample_percent: 20,
      seed_ref: 'seed-1',
      lookup_mode: 'full',
      cycle_break_edges: [],
    });
    expect(unresolved.valid).toBe(false);
    expect(unresolved.cycle).not.toBeNull();
    expect(unresolved.cycleEdgeCandidates.length).toBe(2);

    const resolved = buildSubsetGraphPreview(cyclicTables, cyclicCatalog, {
      target_schema: 'dbo',
      target_table: 'alpha',
      sample_percent: 20,
      seed_ref: 'seed-1',
      lookup_mode: 'full',
      cycle_break_edges: [
        { from_schema: 'dbo', from_table: 'alpha', constraint_name: 'fk_alpha_beta' },
      ],
    });
    expect(resolved.valid).toBe(true);
    expect(resolved.waves.length).toBe(2);
  });
});
