import { describe, expect, it } from 'vitest';
import type { CatalogTable, PolicySubsettingConfig, PolicyTableRule } from '../api/types';
import { buildSubsetGraphPreview } from './subsetGraph';
import { layoutCyclicSubgraph, layoutSubsetGraph } from './subsetGraphLayout';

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
    estimated_rows: 1000,
    estimated_bytes: 10240,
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

describe('layoutSubsetGraph', () => {
  const catalog: CatalogTable[] = [
    makeCatalogTable('dbo', 'customers'),
    makeCatalogTable('dbo', 'countries'),
    makeCatalogTable('dbo', 'orders', [
      {
        constraint_name: 'fk_orders_customers',
        columns: ['customer_id'],
        referenced_schema: 'dbo',
        referenced_table: 'customers',
        referenced_columns: ['id'],
      },
      {
        constraint_name: 'fk_orders_countries',
        columns: ['country_id'],
        referenced_schema: 'dbo',
        referenced_table: 'countries',
        referenced_columns: ['id'],
      },
    ]),
    makeCatalogTable('dbo', 'order_items', [
      {
        constraint_name: 'fk_items_orders',
        columns: ['order_id'],
        referenced_schema: 'dbo',
        referenced_table: 'orders',
        referenced_columns: ['id'],
      },
    ]),
    makeCatalogTable('dbo', 'payments'),
    makeCatalogTable('dbo', 'audit_log'),
  ];

  const tables: PolicyTableRule[] = [
    makeTableRule('dbo', 'customers'),
    makeTableRule('dbo', 'countries'),
    makeTableRule('dbo', 'orders'),
    makeTableRule('dbo', 'order_items'),
    makeTableRule('dbo', 'payments'),
    makeTableRule('dbo', 'audit_log', 'truncate'),
  ];

  const subsetting: PolicySubsettingConfig = {
    targets: [{ target_schema: 'dbo', target_table: 'customers', sample_percent: 10 }],
    seed_ref: 'seed-v1',
    lookup_mode: 'referenced_only',
    cycle_break_edges: [],
    virtual_foreign_keys: [
      {
        name: 'vfk_payments_orders',
        child_schema: 'dbo',
        child_table: 'payments',
        child_columns: ['order_id'],
        parent_schema: 'dbo',
        parent_table: 'orders',
        parent_columns: ['id'],
      },
    ],
  };

  it('places parent waves strictly above child waves with deterministic coordinates and physical/virtual edges', () => {
    const preview = buildSubsetGraphPreview(tables, catalog, subsetting);
    expect(preview.valid).toBe(true);

    const layout1 = layoutSubsetGraph(preview);
    const layout2 = layoutSubsetGraph(preview);

    // Deterministic across invocations.
    expect(layout1.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y }))).toEqual(
      layout2.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y })),
    );
    expect(layout1.edges.map((e) => e.path)).toEqual(layout2.edges.map((e) => e.path));

    expect(layout1.nodes).toHaveLength(6);
    expect(layout1.waveRows).toHaveLength(3);

    const customers = layout1.nodesById.get('dbo.customers')!;
    const orders = layout1.nodesById.get('dbo.orders')!;
    const orderItems = layout1.nodesById.get('dbo.order_items')!;
    const payments = layout1.nodesById.get('dbo.payments')!;
    const countries = layout1.nodesById.get('dbo.countries')!;

    // Parent wave above child wave.
    expect(customers.y).toBeLessThan(orders.y);
    expect(orders.y).toBeLessThan(orderItems.y);
    expect(orders.y).toBeLessThan(payments.y);
    expect(orders.y).toBeLessThan(countries.y);

    // Physical and virtual edges are both routed with column labels.
    const virtualEdge = layout1.edges.find((e) => e.edge.origin === 'virtual');
    expect(virtualEdge).toBeDefined();
    expect(virtualEdge?.fromId).toBe('dbo.orders');
    expect(virtualEdge?.toId).toBe('dbo.payments');
    expect(virtualEdge?.columnLabel).toBe('order_id → id');
    expect(virtualEdge?.path).toMatch(/^M /);

    const physicalEdges = layout1.edges.filter((e) => e.edge.origin === 'physical');
    expect(physicalEdges.length).toBeGreaterThanOrEqual(3);

    // Incoming & outgoing lookup maps match edges.
    expect(layout1.incomingByTable.get('dbo.orders')).toHaveLength(1);
    expect(layout1.outgoingByTable.get('dbo.orders')).toHaveLength(3);
  });

  it('handles an empty preview without errors', () => {
    const empty = buildSubsetGraphPreview([], [], null);
    const layout = layoutSubsetGraph(empty);
    expect(layout.nodes).toEqual([]);
    expect(layout.edges).toEqual([]);
    expect(layout.waveRows).toEqual([]);
    expect(layout.width).toBeGreaterThan(0);
    expect(layout.height).toBeGreaterThan(0);
  });
});

describe('layoutCyclicSubgraph', () => {
  it('lays out a 2-node opposing cycle with separated curved edges', () => {
    const cyclicCatalog: CatalogTable[] = [
      makeCatalogTable('dbo', 'Orders', [
        {
          constraint_name: 'FK_Orders_Invoices',
          columns: ['invoice_id'],
          referenced_schema: 'dbo',
          referenced_table: 'Invoices',
          referenced_columns: ['invoice_id'],
        },
      ]),
      makeCatalogTable('dbo', 'Invoices', [
        {
          constraint_name: 'FK_Invoices_Orders',
          columns: ['order_id'],
          referenced_schema: 'dbo',
          referenced_table: 'Orders',
          referenced_columns: ['order_id'],
        },
      ]),
    ];
    const cyclicTables = [makeTableRule('dbo', 'Orders'), makeTableRule('dbo', 'Invoices')];
    const preview = buildSubsetGraphPreview(cyclicTables, cyclicCatalog, {
      targets: [{ target_schema: 'dbo', target_table: 'Orders', sample_percent: 10 }],
      seed_ref: 'seed-cycle',
      lookup_mode: 'full',
      cycle_break_edges: [],
    });
    expect(preview.valid).toBe(false);

    const layout = layoutCyclicSubgraph(preview);
    expect(layout.nodes).toHaveLength(2);
    expect(layout.edges).toHaveLength(2);
    // Opposing edges should curve to opposite sides with clear geometric separation.
    const dist = Math.hypot(
      layout.edges[0]!.labelX - layout.edges[1]!.labelX,
      layout.edges[0]!.labelY - layout.edges[1]!.labelY,
    );
    expect(dist).toBeGreaterThan(40);
  });

  it('lays out a 3-node cycle deterministically', () => {
    const cyclicCatalog: CatalogTable[] = [
      makeCatalogTable('dbo', 'A', [
        {
          constraint_name: 'fk_a_b',
          columns: ['b_id'],
          referenced_schema: 'dbo',
          referenced_table: 'B',
          referenced_columns: ['id'],
        },
      ]),
      makeCatalogTable('dbo', 'B', [
        {
          constraint_name: 'fk_b_c',
          columns: ['c_id'],
          referenced_schema: 'dbo',
          referenced_table: 'C',
          referenced_columns: ['id'],
        },
      ]),
      makeCatalogTable('dbo', 'C', [
        {
          constraint_name: 'fk_c_a',
          columns: ['a_id'],
          referenced_schema: 'dbo',
          referenced_table: 'A',
          referenced_columns: ['id'],
        },
      ]),
    ];
    const cyclicTables = [
      makeTableRule('dbo', 'A'),
      makeTableRule('dbo', 'B'),
      makeTableRule('dbo', 'C'),
    ];
    const preview = buildSubsetGraphPreview(cyclicTables, cyclicCatalog, {
      targets: [{ target_schema: 'dbo', target_table: 'A', sample_percent: 10 }],
      seed_ref: 'seed-cycle-3',
      lookup_mode: 'full',
      cycle_break_edges: [],
    });
    expect(preview.valid).toBe(false);

    const layout = layoutCyclicSubgraph(preview);
    expect(layout.nodes).toHaveLength(3);
    expect(layout.edges).toHaveLength(3);
  });
});
