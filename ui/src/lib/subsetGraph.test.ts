import { describe, expect, it } from 'vitest';
import type { CatalogTable, PolicySubsettingConfig, PolicyTableRule } from '../api/types';
import {
  buildSubsetGraphPreview,
  decodeSubsettingTablesKey,
  encodeSubsettingTablesKey,
  type SubsetTableSummary,
} from './subsetGraph';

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
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'customers',
          sample_percent: 10,
        },
      ],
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
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'alpha',
          sample_percent: 20,
        },
      ],
      seed_ref: 'seed-1',
      lookup_mode: 'full',
      cycle_break_edges: [],
    });
    expect(unresolved.valid).toBe(false);
    expect(unresolved.cycle).not.toBeNull();
    expect(unresolved.cycleEdgeCandidates.length).toBe(2);

    const resolved = buildSubsetGraphPreview(cyclicTables, cyclicCatalog, {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'alpha',
          sample_percent: 20,
        },
      ],
      seed_ref: 'seed-1',
      lookup_mode: 'full',
      cycle_break_edges: [
        { from_schema: 'dbo', from_table: 'alpha', constraint_name: 'fk_alpha_beta' },
      ],
    });
    expect(resolved.valid).toBe(true);
    expect(resolved.waves.length).toBe(2);
  });

  it('accepts narrow SubsetTableSummary inputs and round-trips projection keys deterministically', () => {
    const summaries: SubsetTableSummary[] = [
      { schema_name: 'dbo', table_name: 'customers', mode: 'de_identify' },
      { schema_name: 'dbo', table_name: 'orders' },
      { schema_name: 'dbo', table_name: 'audit_logs', mode: 'truncate' },
      {
        schema_name: 'weird:schema|name;1',
        table_name: 'table|with:delims;2',
        mode: 'de_identify',
      },
    ];

    const key = encodeSubsettingTablesKey(summaries);
    const decoded = decodeSubsettingTablesKey(key);
    expect(decoded).toEqual([
      { schema_name: 'dbo', table_name: 'customers', mode: 'de_identify' },
      { schema_name: 'dbo', table_name: 'orders', mode: 'de_identify' },
      { schema_name: 'dbo', table_name: 'audit_logs', mode: 'truncate' },
      {
        schema_name: 'weird:schema|name;1',
        table_name: 'table|with:delims;2',
        mode: 'de_identify',
      },
    ]);
    expect(decodeSubsettingTablesKey('')).toEqual([]);

    // Column/row edits do not change the encoded key when order, names, and modes match.
    const editedTables: PolicyTableRule[] = [
      {
        schema_name: 'dbo',
        table_name: 'customers',
        mode: 'de_identify',
        columns: [{ column: 'id', action: 'redact', classification: 'pii' }],
        rows: [{ exclude_when: 'archived = 1' }],
      },
      {
        schema_name: 'dbo',
        table_name: 'orders',
        columns: [{ column: 'id', action: 'null', classification: 'public' }],
        rows: [],
      },
      {
        schema_name: 'dbo',
        table_name: 'audit_logs',
        mode: 'truncate',
        columns: [],
        rows: [],
      },
      {
        schema_name: 'weird:schema|name;1',
        table_name: 'table|with:delims;2',
        mode: 'de_identify',
        columns: [],
        rows: [],
      },
    ];
    expect(encodeSubsettingTablesKey(editedTables)).toBe(key);

    const preview = buildSubsetGraphPreview(decoded.slice(0, 3), catalog, {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'customers',
          sample_percent: 15,
        },
      ],
      seed_ref: 'seed-narrow',
      lookup_mode: 'full',
      cycle_break_edges: [],
    });
    expect(preview.valid).toBe(true);
    expect(preview.waves.map((w) => w.steps.map((s) => s.table))).toEqual([
      ['dbo.audit_logs', 'dbo.customers'],
      ['dbo.orders'],
    ]);
  });

  it('deduplicates multiple FK edges between the same table pair during Kahn scheduling while preserving incomingEdges', () => {
    const multiFkCatalog: CatalogTable[] = [
      makeCatalogTable('dbo', 'users'),
      makeCatalogTable('dbo', 'tickets', [
        {
          constraint_name: 'fk_tickets_reporter',
          columns: ['reporter_id'],
          referenced_schema: 'dbo',
          referenced_table: 'users',
          referenced_columns: ['id'],
        },
        {
          constraint_name: 'fk_tickets_assignee',
          columns: ['assignee_id'],
          referenced_schema: 'dbo',
          referenced_table: 'users',
          referenced_columns: ['id'],
        },
      ]),
    ];
    const multiFkTables: SubsetTableSummary[] = [
      { schema_name: 'dbo', table_name: 'users', mode: 'de_identify' },
      { schema_name: 'dbo', table_name: 'tickets', mode: 'de_identify' },
    ];

    const preview = buildSubsetGraphPreview(multiFkTables, multiFkCatalog, {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'users',
          sample_percent: 10,
        },
      ],
      seed_ref: 'seed-multi-fk',
      lookup_mode: 'full',
      cycle_break_edges: [],
    });

    expect(preview.valid).toBe(true);
    expect(preview.waves.map((w) => w.steps.map((s) => s.table))).toEqual([
      ['dbo.users'],
      ['dbo.tickets'],
    ]);
    expect(preview.waves[1]?.steps[0]?.incomingEdges).toHaveLength(2);
  });

  it('scales linearly on a 500-table deep FK chain with exact wave and incoming edge parity', () => {
    const chainLength = 500;
    const chainCatalog: CatalogTable[] = [];
    const chainTables: SubsetTableSummary[] = [];

    for (let i = 0; i < chainLength; i += 1) {
      const name = `chain_${String(i).padStart(4, '0')}`;
      const fks: CatalogTable['foreign_keys'] =
        i === 0
          ? []
          : [
              {
                constraint_name: `fk_${i}_to_${i - 1}`,
                columns: ['parent_id'],
                referenced_schema: 'dbo',
                referenced_table: `chain_${String(i - 1).padStart(4, '0')}`,
                referenced_columns: ['id'],
              },
            ];
      chainCatalog.push(makeCatalogTable('dbo', name, fks));
      chainTables.push({ schema_name: 'dbo', table_name: name, mode: 'de_identify' });
    }

    const startMs = performance.now();
    const preview = buildSubsetGraphPreview(chainTables, chainCatalog, {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'chain_0000',
          sample_percent: 10,
        },
      ],
      seed_ref: 'seed-deep-chain',
      lookup_mode: 'full',
      cycle_break_edges: [],
    });
    const elapsedMs = performance.now() - startMs;

    expect(preview.valid).toBe(true);
    expect(preview.error).toBeNull();
    expect(preview.cycle).toBeNull();
    expect(preview.waves).toHaveLength(chainLength);

    for (let i = 0; i < chainLength; i += 1) {
      const wave = preview.waves[i]!;
      expect(wave.index).toBe(i);
      expect(wave.steps).toHaveLength(1);
      const step = wave.steps[0]!;
      expect(step.table).toBe(`dbo.chain_${String(i).padStart(4, '0')}`);
      expect(step.waveIndex).toBe(i);
      expect(step.role).toBe(i === 0 ? 'root' : 'downstream');
      if (i === 0) {
        expect(step.incomingEdges).toEqual([]);
      } else {
        expect(step.incomingEdges).toHaveLength(1);
        expect(step.incomingEdges[0]?.fromTable).toBe(
          `dbo.chain_${String(i - 1).padStart(4, '0')}`,
        );
        expect(step.incomingEdges[0]?.direction).toBe('parent_to_child');
      }
    }

    // Generous ceiling to catch O(V^2) regressions while avoiding CI flakiness.
    expect(elapsedMs).toBeLessThan(250);
  });

  it('handles deep upstream lookup chains in referenced_only mode', () => {
    const lookupDepth = 100;
    const lookupCatalog: CatalogTable[] = [];
    const lookupTables: SubsetTableSummary[] = [];

    // root -> lookup_000 -> lookup_001 -> ... -> lookup_099
    for (let i = 0; i < lookupDepth; i += 1) {
      const name = `lookup_${String(i).padStart(3, '0')}`;
      const fks: CatalogTable['foreign_keys'] =
        i === lookupDepth - 1
          ? []
          : [
              {
                constraint_name: `fk_lookup_${i}_to_${i + 1}`,
                columns: ['ref_id'],
                referenced_schema: 'dbo',
                referenced_table: `lookup_${String(i + 1).padStart(3, '0')}`,
                referenced_columns: ['id'],
              },
            ];
      lookupCatalog.push(makeCatalogTable('dbo', name, fks));
      lookupTables.push({ schema_name: 'dbo', table_name: name, mode: 'de_identify' });
    }

    lookupCatalog.push(
      makeCatalogTable('dbo', 'root_orders', [
        {
          constraint_name: 'fk_root_to_lookup_000',
          columns: ['lookup_id'],
          referenced_schema: 'dbo',
          referenced_table: 'lookup_000',
          referenced_columns: ['id'],
        },
      ]),
    );
    lookupTables.push({ schema_name: 'dbo', table_name: 'root_orders', mode: 'de_identify' });

    const preview = buildSubsetGraphPreview(lookupTables, lookupCatalog, {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'root_orders',
          sample_percent: 5,
        },
      ],
      seed_ref: 'seed-lookup-chain',
      lookup_mode: 'referenced_only',
      cycle_break_edges: [],
    });

    expect(preview.valid).toBe(true);
    expect(preview.waves).toHaveLength(lookupDepth + 1);
    expect(preview.waves[0]?.steps[0]?.table).toBe('dbo.root_orders');
    expect(preview.waves[0]?.steps[0]?.role).toBe('root');
    expect(preview.waves[1]?.steps[0]?.table).toBe('dbo.lookup_000');
    expect(preview.waves[1]?.steps[0]?.role).toBe('upstream_lookup');
    expect(preview.waves[lookupDepth]?.steps[0]?.table).toBe(
      `dbo.lookup_${String(lookupDepth - 1).padStart(3, '0')}`,
    );
    expect(preview.waves[lookupDepth]?.steps[0]?.role).toBe('upstream_lookup');
  });

  it('merges virtual_foreign_keys on a catalog with zero physical FKs and tags edge origins', () => {
    const bakCatalog: CatalogTable[] = [
      makeCatalogTable('dbo', 'customers'),
      makeCatalogTable('dbo', 'orders'),
      makeCatalogTable('dbo', 'order_items'),
      makeCatalogTable('dbo', 'products'),
    ];
    const bakTables: PolicyTableRule[] = [
      makeTableRule('dbo', 'customers'),
      makeTableRule('dbo', 'orders'),
      makeTableRule('dbo', 'order_items'),
      makeTableRule('dbo', 'products'),
    ];

    const preview = buildSubsetGraphPreview(bakTables, bakCatalog, {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'customers',
          sample_percent: 10,
        },
      ],
      seed_ref: 'lower-env-seed-v1',
      lookup_mode: 'referenced_only',
      cycle_break_edges: [],
      virtual_foreign_keys: [
        {
          name: 'vfk_orders_customers',
          child_schema: 'dbo',
          child_table: 'orders',
          child_columns: ['customer_id'],
          parent_schema: 'dbo',
          parent_table: 'customers',
          parent_columns: ['id'],
        },
        {
          name: 'vfk_items_orders',
          child_schema: 'dbo',
          child_table: 'order_items',
          child_columns: ['order_id'],
          parent_schema: 'dbo',
          parent_table: 'orders',
          parent_columns: ['id'],
        },
        {
          name: 'vfk_items_products',
          child_schema: 'dbo',
          child_table: 'order_items',
          child_columns: ['product_id'],
          parent_schema: 'dbo',
          parent_table: 'products',
          parent_columns: ['id'],
        },
      ],
    });

    expect(preview.valid).toBe(true);
    expect(preview.waves.map((w) => w.steps.map((s) => s.table))).toEqual([
      ['dbo.customers'],
      ['dbo.orders'],
      ['dbo.order_items'],
      ['dbo.products'],
    ]);
    expect(preview.waves[1]?.steps[0]?.role).toBe('downstream');
    expect(preview.waves[1]?.steps[0]?.incomingEdges[0]?.origin).toBe('virtual');
    expect(preview.waves[2]?.steps[0]?.role).toBe('downstream');
    expect(preview.waves[2]?.steps[0]?.incomingEdges[0]?.origin).toBe('virtual');
    expect(preview.waves[3]?.steps[0]?.role).toBe('upstream_lookup');
    expect(preview.waves[3]?.steps[0]?.incomingEdges[0]?.origin).toBe('virtual');
  });

  it('detects cycles involving virtual foreign keys and tags cycle edge origins', () => {
    const mixedCatalog: CatalogTable[] = [
      makeCatalogTable('dbo', 'customers'),
      makeCatalogTable('dbo', 'orders', [
        {
          constraint_name: 'fk_orders_customers',
          columns: ['customer_id'],
          referenced_schema: 'dbo',
          referenced_table: 'customers',
          referenced_columns: ['id'],
        },
      ]),
    ];
    const mixedTables = [makeTableRule('dbo', 'customers'), makeTableRule('dbo', 'orders')];

    const preview = buildSubsetGraphPreview(mixedTables, mixedCatalog, {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'customers',
          sample_percent: 10,
        },
      ],
      seed_ref: 'seed-1',
      lookup_mode: 'full',
      cycle_break_edges: [],
      virtual_foreign_keys: [
        {
          name: 'vfk_customers_orders',
          child_schema: 'dbo',
          child_table: 'customers',
          child_columns: ['latest_order_id'],
          parent_schema: 'dbo',
          parent_table: 'orders',
          parent_columns: ['id'],
        },
      ],
    });

    expect(preview.valid).toBe(false);
    expect(preview.cycle).not.toBeNull();
    expect(preview.cycleEdgeCandidates).toEqual([
      expect.objectContaining({
        constraintName: 'fk_orders_customers',
        origin: 'physical',
      }),
      expect.objectContaining({
        constraintName: 'vfk_customers_orders',
        origin: 'virtual',
      }),
    ]);
  });

  it('flags virtual foreign keys referencing removed child, parent, or both tables with structured orphan details', () => {
    const partialTables = [makeTableRule('dbo', 'customers'), makeTableRule('dbo', 'orders')];

    const missingChild = buildSubsetGraphPreview(partialTables, catalog, {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'customers',
          sample_percent: 10,
        },
      ],
      seed_ref: 'seed-1',
      lookup_mode: 'full',
      cycle_break_edges: [],
      virtual_foreign_keys: [
        {
          name: 'vfk_claims_customers',
          child_schema: 'dbo',
          child_table: 'billing_claims',
          child_columns: ['customer_id'],
          parent_schema: 'dbo',
          parent_table: 'customers',
          parent_columns: ['id'],
        },
      ],
    });
    expect(missingChild.valid).toBe(false);
    expect(missingChild.error).toContain('vfk_claims_customers');
    expect(missingChild.error).toContain('dbo.billing_claims');
    expect(missingChild.orphanedVirtualFks).toEqual([
      {
        name: 'vfk_claims_customers',
        childTable: 'dbo.billing_claims',
        parentTable: 'dbo.customers',
        missingChild: true,
        missingParent: false,
      },
    ]);
    expect(missingChild.waves).toEqual([]);

    const missingBothAndMultiple = buildSubsetGraphPreview(partialTables, catalog, {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'customers',
          sample_percent: 10,
        },
      ],
      seed_ref: 'seed-1',
      lookup_mode: 'full',
      cycle_break_edges: [],
      virtual_foreign_keys: [
        {
          name: 'vfk_orders_missing_parent',
          child_schema: 'dbo',
          child_table: 'orders',
          child_columns: ['product_id'],
          parent_schema: 'dbo',
          parent_table: 'products',
          parent_columns: ['id'],
        },
        {
          name: 'vfk_both_removed',
          child_schema: 'dbo',
          child_table: 'invoices',
          child_columns: ['account_id'],
          parent_schema: 'dbo',
          parent_table: 'accounts',
          parent_columns: ['id'],
        },
      ],
    });
    expect(missingBothAndMultiple.valid).toBe(false);
    expect(missingBothAndMultiple.error).toContain('2 virtual foreign keys');
    expect(missingBothAndMultiple.orphanedVirtualFks).toEqual([
      {
        name: 'vfk_orders_missing_parent',
        childTable: 'dbo.orders',
        parentTable: 'dbo.products',
        missingChild: false,
        missingParent: true,
      },
      {
        name: 'vfk_both_removed',
        childTable: 'dbo.invoices',
        parentTable: 'dbo.accounts',
        missingChild: true,
        missingParent: true,
      },
    ]);
  });

  it('does not treat virtual foreign keys referencing truncated allow-listed tables as orphans', () => {
    const preview = buildSubsetGraphPreview(tables, catalog, {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'customers',
          sample_percent: 10,
        },
      ],
      seed_ref: 'seed-1',
      lookup_mode: 'full',
      cycle_break_edges: [],
      virtual_foreign_keys: [
        {
          name: 'vfk_audit_customers',
          child_schema: 'dbo',
          child_table: 'audit_logs',
          child_columns: ['customer_id'],
          parent_schema: 'dbo',
          parent_table: 'customers',
          parent_columns: ['id'],
        },
      ],
    });
    expect(preview.valid).toBe(true);
    expect(preview.error).toBeNull();
    expect(preview.orphanedVirtualFks).toEqual([]);
  });

  it('assigns preserve_destination role, round-trips key encoding, excludes from FK graph, and rejects as target', () => {
    const summaries: SubsetTableSummary[] = [
      { schema_name: 'dbo', table_name: 'customers', mode: 'de_identify' },
      { schema_name: 'dbo', table_name: 'orders', mode: 'de_identify' },
      { schema_name: 'dbo', table_name: 'audit_logs', mode: 'preserve_destination' },
    ];
    const encoded = encodeSubsettingTablesKey(summaries);
    expect(decodeSubsettingTablesKey(encoded)).toEqual(summaries);

    const preview = buildSubsetGraphPreview(summaries, catalog, {
      targets: [{ target_schema: 'dbo', target_table: 'customers', sample_percent: 10 }],
      seed_ref: 'seed-preserve',
      lookup_mode: 'full',
      cycle_break_edges: [],
    });
    expect(preview.valid).toBe(true);
    const auditStep = preview.waves[0]?.steps.find((s) => s.table === 'dbo.audit_logs');
    expect(auditStep).toMatchObject({
      table: 'dbo.audit_logs',
      mode: 'preserve_destination',
      role: 'preserve_destination',
    });

    const badRoot = buildSubsetGraphPreview(summaries, catalog, {
      targets: [{ target_schema: 'dbo', target_table: 'audit_logs', sample_percent: 10 }],
      seed_ref: 'seed-preserve',
      lookup_mode: 'full',
      cycle_break_edges: [],
    });
    expect(badRoot.valid).toBe(false);
    expect(badRoot.error).toContain('Preserve destination');
  });

  it('assigns incremental role, round-trips key encoding, excludes from FK graph, and rejects as target', () => {
    const summaries: SubsetTableSummary[] = [
      { schema_name: 'dbo', table_name: 'customers', mode: 'de_identify' },
      { schema_name: 'dbo', table_name: 'orders', mode: 'de_identify' },
      { schema_name: 'dbo', table_name: 'audit_logs', mode: 'incremental' },
    ];
    const encoded = encodeSubsettingTablesKey(summaries);
    expect(decodeSubsettingTablesKey(encoded)).toEqual(summaries);

    const preview = buildSubsetGraphPreview(summaries, catalog, {
      targets: [{ target_schema: 'dbo', target_table: 'customers', sample_percent: 10 }],
      seed_ref: 'seed-inc',
      lookup_mode: 'full',
      cycle_break_edges: [],
    });
    expect(preview.valid).toBe(true);
    const incStep = preview.waves[0]?.steps.find((s) => s.table === 'dbo.audit_logs');
    expect(incStep).toMatchObject({
      table: 'dbo.audit_logs',
      mode: 'incremental',
      role: 'incremental',
    });

    const badRoot = buildSubsetGraphPreview(summaries, catalog, {
      targets: [{ target_schema: 'dbo', target_table: 'audit_logs', sample_percent: 10 }],
      seed_ref: 'seed-inc',
      lookup_mode: 'full',
      cycle_break_edges: [],
    });
    expect(badRoot.valid).toBe(false);
    expect(badRoot.error).toContain('Incremental');
  });

  it('schedules related parent and child targets with union metadata and cascades to grandchildren', () => {
    const preview = buildSubsetGraphPreview(tables, catalog, {
      targets: [
        { target_schema: 'dbo', target_table: 'customers', sample_percent: 10 },
        { target_schema: 'dbo', target_table: 'orders', sample_percent: 50 },
      ],
      seed_ref: 'seed-union',
      lookup_mode: 'referenced_only',
      cycle_break_edges: [],
    });

    expect(preview.valid).toBe(true);
    expect(preview.waves).toHaveLength(4);
    const wave0Customers = preview.waves[0]?.steps.find((s) => s.table === 'dbo.customers');
    expect(wave0Customers?.role).toBe('root');
    expect(wave0Customers?.samplePercent).toBe(10);
    expect(wave0Customers?.isUnionTarget).toBe(false);

    const wave1Orders = preview.waves[1]?.steps.find((s) => s.table === 'dbo.orders');
    expect(wave1Orders?.role).toBe('root');
    expect(wave1Orders?.samplePercent).toBe(50);
    expect(wave1Orders?.isUnionTarget).toBe(true);
    expect(wave1Orders?.unionParentTables).toEqual(['dbo.customers']);

    const wave2Items = preview.waves[2]?.steps.find((s) => s.table === 'dbo.order_items');
    expect(wave2Items?.role).toBe('downstream');
  });

  it('rejects empty or duplicate target tables', () => {
    const empty = buildSubsetGraphPreview(tables, catalog, {
      targets: [],
      seed_ref: 'seed-empty',
      lookup_mode: 'full',
      cycle_break_edges: [],
    });
    expect(empty.valid).toBe(false);
    expect(empty.error).toContain('at least one target');

    const dup = buildSubsetGraphPreview(tables, catalog, {
      targets: [
        { target_schema: 'dbo', target_table: 'customers', sample_percent: 10 },
        { target_schema: 'dbo', target_table: 'customers', sample_percent: 25 },
      ],
      seed_ref: 'seed-dup',
      lookup_mode: 'full',
      cycle_break_edges: [],
    });
    expect(dup.valid).toBe(false);
    expect(dup.error).toContain('Duplicate target table "dbo.customers"');
  });

  it('truncates unconnected de_identify tables when out_of_subset_mode is truncate while protecting transitive upstream lookups and preserve_destination', () => {
    const extendedCatalog: CatalogTable[] = [
      ...catalog.map((t) =>
        t.table_name === 'products'
          ? {
              ...t,
              foreign_keys: [
                ...(t.foreign_keys ?? []),
                {
                  constraint_name: 'fk_products_categories',
                  columns: ['category_id'],
                  referenced_schema: 'dbo',
                  referenced_table: 'categories',
                  referenced_columns: ['category_id'],
                },
              ],
            }
          : t,
      ),
      {
        id: 'cat-categories',
        schema_name: 'dbo',
        table_name: 'categories',
        primary_key: ['category_id'],
        columns: [],
        foreign_keys: [],
      },
      {
        id: 'cat-unrelated',
        schema_name: 'dbo',
        table_name: 'unrelated_events',
        primary_key: ['event_id'],
        columns: [],
        foreign_keys: [],
      },
      {
        id: 'cat-preserved',
        schema_name: 'dbo',
        table_name: 'preserved_notes',
        primary_key: ['note_id'],
        columns: [],
        foreign_keys: [],
      },
    ];
    const extendedTables: PolicyTableRule[] = [
      ...tables,
      { schema_name: 'dbo', table_name: 'categories', mode: 'de_identify', columns: [], rows: [] },
      {
        schema_name: 'dbo',
        table_name: 'unrelated_events',
        mode: 'de_identify',
        columns: [],
        rows: [],
      },
      {
        schema_name: 'dbo',
        table_name: 'preserved_notes',
        mode: 'preserve_destination',
        columns: [],
        rows: [],
      },
    ];

    const previewFullLookup = buildSubsetGraphPreview(extendedTables, extendedCatalog, {
      targets: [{ target_schema: 'dbo', target_table: 'customers', sample_percent: 10 }],
      seed_ref: 'seed-oos',
      lookup_mode: 'full',
      out_of_subset_mode: 'truncate',
      cycle_break_edges: [],
    });
    expect(previewFullLookup.valid).toBe(true);
    expect(previewFullLookup.outOfSubsetCount).toBe(1);
    const rolesFull = new Map(
      previewFullLookup.waves.flatMap((w) => w.steps.map((s) => [s.table, s.role])),
    );
    expect(rolesFull.get('dbo.customers')).toBe('root');
    expect(rolesFull.get('dbo.orders')).toBe('downstream');
    expect(rolesFull.get('dbo.order_items')).toBe('downstream');
    expect(rolesFull.get('dbo.products')).toBe('full');
    expect(rolesFull.get('dbo.categories')).toBe('full');
    expect(rolesFull.get('dbo.unrelated_events')).toBe('truncate');
    expect(rolesFull.get('dbo.preserved_notes')).toBe('preserve_destination');
    expect(rolesFull.get('dbo.audit_logs')).toBe('truncate');

    const previewRefLookup = buildSubsetGraphPreview(extendedTables, extendedCatalog, {
      targets: [{ target_schema: 'dbo', target_table: 'customers', sample_percent: 10 }],
      seed_ref: 'seed-oos',
      lookup_mode: 'referenced_only',
      out_of_subset_mode: 'truncate',
      cycle_break_edges: [],
    });
    expect(previewRefLookup.valid).toBe(true);
    expect(previewRefLookup.outOfSubsetCount).toBe(1);
    const rolesRef = new Map(
      previewRefLookup.waves.flatMap((w) => w.steps.map((s) => [s.table, s.role])),
    );
    expect(rolesRef.get('dbo.products')).toBe('upstream_lookup');
    expect(rolesRef.get('dbo.categories')).toBe('upstream_lookup');
    expect(rolesRef.get('dbo.unrelated_events')).toBe('truncate');
  });

  it('merges policy-level and legacy virtual foreign keys for cascade waves, cycle detection, and orphan warnings', () => {
    const tablesNoPhysicalFk: PolicyTableRule[] = [
      { schema_name: 'dbo', table_name: 'patients', columns: [], rows: [] },
      { schema_name: 'dbo', table_name: 'encounters', columns: [], rows: [] },
      { schema_name: 'dbo', table_name: 'lab_results', columns: [], rows: [] },
    ];
    const catalogNoPhysicalFk: CatalogTable[] = [
      {
        id: 't1',
        schema_name: 'dbo',
        table_name: 'patients',
        description: null,
        estimated_rows: 1000,
        estimated_bytes: 10000,
        primary_key: ['id'],
        foreign_keys: [],
        columns: [],
      },
      {
        id: 't2',
        schema_name: 'dbo',
        table_name: 'encounters',
        description: null,
        estimated_rows: 3000,
        estimated_bytes: 30000,
        primary_key: ['id'],
        foreign_keys: [],
        columns: [],
      },
      {
        id: 't3',
        schema_name: 'dbo',
        table_name: 'lab_results',
        description: null,
        estimated_rows: 9000,
        estimated_bytes: 90000,
        primary_key: ['id'],
        foreign_keys: [],
        columns: [],
      },
    ];

    const policyVfks = [
      {
        name: 'vfk_encounters_patients',
        child_schema: 'dbo',
        child_table: 'encounters',
        child_columns: ['patient_id'],
        parent_schema: 'dbo',
        parent_table: 'patients',
        parent_columns: ['id'],
      },
    ];
    const legacyVfks = [
      {
        name: 'vfk_labs_encounters',
        child_schema: 'dbo',
        child_table: 'lab_results',
        child_columns: ['encounter_id'],
        parent_schema: 'dbo',
        parent_table: 'encounters',
        parent_columns: ['id'],
      },
    ];

    const preview = buildSubsetGraphPreview(
      tablesNoPhysicalFk,
      catalogNoPhysicalFk,
      {
        targets: [{ target_schema: 'dbo', target_table: 'patients', sample_percent: 10 }],
        seed_ref: 'seed-merged-vfk',
        lookup_mode: 'full',
        cycle_break_edges: [],
        virtual_foreign_keys: legacyVfks,
      },
      policyVfks,
    );

    expect(preview.valid).toBe(true);
    expect(preview.waves).toHaveLength(3);
    expect(preview.waves[0]?.steps.map((s) => s.table)).toEqual(['dbo.patients']);
    expect(preview.waves[1]?.steps.map((s) => s.table)).toEqual(['dbo.encounters']);
    expect(preview.waves[2]?.steps.map((s) => s.table)).toEqual(['dbo.lab_results']);

    const cyclicPreview = buildSubsetGraphPreview(
      tablesNoPhysicalFk,
      catalogNoPhysicalFk,
      {
        targets: [{ target_schema: 'dbo', target_table: 'patients', sample_percent: 10 }],
        seed_ref: 'seed-cycle-vfk',
        lookup_mode: 'full',
        cycle_break_edges: [],
        virtual_foreign_keys: [
          {
            name: 'vfk_patients_encounters',
            child_schema: 'dbo',
            child_table: 'patients',
            child_columns: ['id'],
            parent_schema: 'dbo',
            parent_table: 'encounters',
            parent_columns: ['patient_id'],
          },
        ],
      },
      policyVfks,
    );
    expect(cyclicPreview.valid).toBe(false);
    expect(cyclicPreview.cycleEdgeCandidates.map((c) => c.constraintName)).toEqual(
      expect.arrayContaining(['vfk_encounters_patients', 'vfk_patients_encounters']),
    );

    const orphanedPreview = buildSubsetGraphPreview(
      tablesNoPhysicalFk.slice(0, 1),
      catalogNoPhysicalFk,
      {
        targets: [{ target_schema: 'dbo', target_table: 'patients', sample_percent: 10 }],
        seed_ref: 'seed-orphan-vfk',
        lookup_mode: 'full',
        cycle_break_edges: [],
      },
      policyVfks,
    );
    expect(orphanedPreview.valid).toBe(false);
    expect(orphanedPreview.orphanedVirtualFks).toEqual([
      {
        name: 'vfk_encounters_patients',
        childTable: 'dbo.encounters',
        parentTable: 'dbo.patients',
        missingChild: true,
        missingParent: false,
      },
    ]);
  });
});
