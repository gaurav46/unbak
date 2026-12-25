import { describe, expect, it } from 'vitest';
import type { CatalogTable, PolicySubsettingConfig, PolicyTableRule } from '../api/types';
import { buildSubsetGraphPreview, type SubsetGraphPreview } from './subsetGraph';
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

  it('preserves barycenter ordering, orphan Infinity tie-breaking, port spread, and parallel edge label staggering', () => {
    const multiWavePreview: SubsetGraphPreview = {
      valid: true,
      error: null,
      cycle: null,
      cycleEdgeCandidates: [],
      orphanedVirtualFks: [],
      waves: [
        {
          index: 0,
          steps: [
            {
              table: 'dbo.c_parent',
              mode: 'de_identify',
              role: 'root',
              waveIndex: 0,
              samplePercent: 10,
              incomingEdges: [],
            },
            {
              table: 'dbo.a_parent',
              mode: 'de_identify',
              role: 'root',
              waveIndex: 0,
              samplePercent: 10,
              incomingEdges: [],
            },
            {
              table: 'dbo.b_parent',
              mode: 'de_identify',
              role: 'root',
              waveIndex: 0,
              samplePercent: 10,
              incomingEdges: [],
            },
          ],
        },
        {
          index: 1,
          steps: [
            {
              table: 'dbo.orphan_z',
              mode: 'truncate',
              role: 'truncate',
              waveIndex: 1,
              incomingEdges: [],
            },
            {
              table: 'dbo.child_right',
              mode: 'de_identify',
              role: 'downstream',
              waveIndex: 1,
              incomingEdges: [
                {
                  fromTable: 'dbo.c_parent',
                  toTable: 'dbo.child_right',
                  constraintName: 'fk_right_c',
                  columns: ['c_id'],
                  referencedColumns: ['id'],
                  direction: 'parent_to_child',
                  origin: 'physical',
                },
              ],
            },
            {
              table: 'dbo.child_mid',
              mode: 'de_identify',
              role: 'downstream',
              waveIndex: 1,
              incomingEdges: [
                {
                  fromTable: 'dbo.a_parent',
                  toTable: 'dbo.child_mid',
                  constraintName: 'fk_mid_a_primary',
                  columns: ['a_id'],
                  referencedColumns: ['id'],
                  direction: 'parent_to_child',
                  origin: 'physical',
                },
                {
                  fromTable: 'dbo.a_parent',
                  toTable: 'dbo.child_mid',
                  constraintName: 'vfk_mid_a_secondary',
                  columns: ['alt_a_id'],
                  referencedColumns: ['id'],
                  direction: 'parent_to_child',
                  origin: 'virtual',
                },
                {
                  fromTable: 'dbo.c_parent',
                  toTable: 'dbo.child_mid',
                  constraintName: 'fk_mid_c',
                  columns: ['c_id'],
                  referencedColumns: ['id'],
                  direction: 'parent_to_child',
                  origin: 'physical',
                },
              ],
            },
            {
              table: 'dbo.orphan_a',
              mode: 'truncate',
              role: 'truncate',
              waveIndex: 1,
              incomingEdges: [],
            },
            {
              table: 'dbo.child_left',
              mode: 'de_identify',
              role: 'downstream',
              waveIndex: 1,
              incomingEdges: [
                {
                  fromTable: 'dbo.a_parent',
                  toTable: 'dbo.child_left',
                  constraintName: 'fk_left_a',
                  columns: ['a_id'],
                  referencedColumns: ['id'],
                  direction: 'parent_to_child',
                  origin: 'physical',
                },
              ],
            },
          ],
        },
        {
          index: 2,
          steps: [
            {
              table: 'dbo.grandchild',
              mode: 'de_identify',
              role: 'downstream',
              waveIndex: 2,
              incomingEdges: [
                {
                  fromTable: 'dbo.child_right',
                  toTable: 'dbo.grandchild',
                  constraintName: 'fk_grandchild_right',
                  columns: ['right_id'],
                  referencedColumns: ['id'],
                  direction: 'parent_to_child',
                  origin: 'physical',
                },
                {
                  fromTable: 'dbo.child_left',
                  toTable: 'dbo.grandchild',
                  constraintName: 'fk_grandchild_left',
                  columns: ['left_id'],
                  referencedColumns: ['id'],
                  direction: 'parent_to_child',
                  origin: 'physical',
                },
              ],
            },
          ],
        },
      ],
    };

    const layout = layoutSubsetGraph(multiWavePreview);
    const wave0Ids = layout.nodes.filter((n) => n.waveIndex === 0).map((n) => n.id);
    const wave1Ids = layout.nodes.filter((n) => n.waveIndex === 1).map((n) => n.id);
    const wave2Ids = layout.nodes.filter((n) => n.waveIndex === 2).map((n) => n.id);

    // Wave 0 sorts alphabetically; Wave 1 sorts by precomputed barycenter with orphans last (alphabetically).
    expect(wave0Ids).toEqual(['dbo.a_parent', 'dbo.b_parent', 'dbo.c_parent']);
    expect(wave1Ids).toEqual([
      'dbo.child_left',
      'dbo.child_mid',
      'dbo.child_right',
      'dbo.orphan_a',
      'dbo.orphan_z',
    ]);
    expect(wave2Ids).toEqual(['dbo.grandchild']);

    // Parallel edges between (dbo.a_parent -> dbo.child_mid) are staggered vertically by 24px.
    const parallelEdges = layout.edges.filter(
      (e) => e.fromId === 'dbo.a_parent' && e.toId === 'dbo.child_mid',
    );
    expect(parallelEdges).toHaveLength(2);
    expect(parallelEdges[1]!.labelY - parallelEdges[0]!.labelY).toBe(24);

    // Outgoing ports from dbo.a_parent spread left-to-right matching target X order.
    const fromAParent = layout.edges.filter((e) => e.fromId === 'dbo.a_parent');
    const leftEdge = fromAParent.find((e) => e.toId === 'dbo.child_left')!;
    const midEdge = fromAParent.find((e) => e.edge.constraintName === 'fk_mid_a_primary')!;
    const startXOf = (path: string) => Number(path.split(' ')[1]);
    expect(startXOf(leftEdge.path)).toBeLessThan(startXOf(midEdge.path));

    // Deterministic coordinates and paths across repeated runs.
    const layoutAgain = layoutSubsetGraph(multiWavePreview);
    expect(layoutAgain.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y }))).toEqual(
      layout.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y })),
    );
    expect(
      layoutAgain.edges.map((e) => ({
        id: e.id,
        path: e.path,
        labelX: e.labelX,
        labelY: e.labelY,
      })),
    ).toEqual(
      layout.edges.map((e) => ({
        id: e.id,
        path: e.path,
        labelX: e.labelX,
        labelY: e.labelY,
      })),
    );
  });

  it('scales cleanly on a synthetic 400-table, 1200-edge multi-wave DAG', () => {
    const tableCount = 400;
    const targetEdgeCount = 1200;
    const waveCount = 8;
    const perWave = tableCount / waveCount;
    let createdEdges = 0;

    const waves: SubsetGraphPreview['waves'] = [];
    for (let w = 0; w < waveCount; w += 1) {
      const steps: SubsetGraphPreview['waves'][number]['steps'] = [];
      for (let i = 0; i < perWave; i += 1) {
        const idx = w * perWave + i;
        const table = `dbo.t_${String(idx).padStart(4, '0')}`;
        const incomingEdges: SubsetGraphPreview['waves'][number]['steps'][number]['incomingEdges'] =
          [];
        if (w > 0) {
          const edgesForNode = Math.min(
            4,
            Math.ceil((targetEdgeCount - createdEdges) / Math.max(1, tableCount - idx)),
          );
          for (let e = 0; e < edgesForNode && createdEdges < targetEdgeCount; e += 1) {
            const parentWave = (w - 1 - (e % w) + w) % w;
            const parentIdx = parentWave * perWave + ((i * 7 + e * 13) % perWave);
            const fromTable = `dbo.t_${String(parentIdx).padStart(4, '0')}`;
            incomingEdges.push({
              fromTable,
              toTable: table,
              constraintName: `fk_${idx}_${parentIdx}_${e}`,
              columns: [`col_${e}`],
              referencedColumns: ['id'],
              direction: 'parent_to_child',
              origin: e % 5 === 0 ? 'virtual' : 'physical',
            });
            createdEdges += 1;
          }
        }
        steps.push({
          table,
          mode: 'de_identify',
          role: w === 0 ? 'root' : 'downstream',
          waveIndex: w,
          samplePercent: w === 0 ? 10 : undefined,
          incomingEdges,
        });
      }
      waves.push({ index: w, steps });
    }

    const largePreview: SubsetGraphPreview = {
      valid: true,
      error: null,
      cycle: null,
      cycleEdgeCandidates: [],
      orphanedVirtualFks: [],
      waves,
    };

    const startMs = performance.now();
    const layout = layoutSubsetGraph(largePreview);
    const elapsedMs = performance.now() - startMs;

    expect(layout.nodes).toHaveLength(400);
    expect(layout.edges).toHaveLength(1200);
    expect(layout.waveRows).toHaveLength(8);
    expect(layout.edges.every((e) => /^M [\d.]+ [\d.]+ [CQ] /.test(e.path))).toBe(true);

    let totalIncoming = 0;
    for (const list of layout.incomingByTable.values()) totalIncoming += list.length;
    let totalOutgoing = 0;
    for (const list of layout.outgoingByTable.values()) totalOutgoing += list.length;
    expect(totalIncoming).toBe(1200);
    expect(totalOutgoing).toBe(1200);

    // Linear-time layout should complete well under 500ms even on contended CI runners.
    expect(elapsedMs).toBeLessThan(500);
  });

  it('uses 256x96 node dimensions across DAG and cycle layouts', () => {
    const preview = buildSubsetGraphPreview(tables, catalog, subsetting);
    const dagLayout = layoutSubsetGraph(preview);
    for (const node of dagLayout.nodes) {
      expect(node.width).toBe(256);
      expect(node.height).toBe(96);
    }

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
    const cyclePreview = buildSubsetGraphPreview(
      [makeTableRule('dbo', 'Orders'), makeTableRule('dbo', 'Invoices')],
      cyclicCatalog,
      {
        targets: [{ target_schema: 'dbo', target_table: 'Orders', sample_percent: 10 }],
        seed_ref: 'seed-cycle',
        lookup_mode: 'full',
        cycle_break_edges: [],
      },
    );
    const cycleLayout = layoutCyclicSubgraph(cyclePreview);
    for (const node of cycleLayout.nodes) {
      expect(node.width).toBe(256);
      expect(node.height).toBe(96);
    }
  });

  function sampleSvgPath(pathData: string): Array<{ x: number; y: number }> {
    const tokens = pathData.match(/[MLCQ]|-?\d+(?:\.\d+)?/g) ?? [];
    const points: Array<{ x: number; y: number }> = [];
    let i = 0;
    let cx = 0;
    let cy = 0;
    while (i < tokens.length) {
      const cmd = tokens[i++];
      if (cmd === 'M') {
        cx = Number(tokens[i++]);
        cy = Number(tokens[i++]);
        points.push({ x: cx, y: cy });
      } else if (cmd === 'L') {
        const nx = Number(tokens[i++]);
        const ny = Number(tokens[i++]);
        for (let s = 1; s <= 16; s++) {
          const t = s / 16;
          points.push({ x: cx + (nx - cx) * t, y: cy + (ny - cy) * t });
        }
        cx = nx;
        cy = ny;
      } else if (cmd === 'Q') {
        const qx = Number(tokens[i++]);
        const qy = Number(tokens[i++]);
        const nx = Number(tokens[i++]);
        const ny = Number(tokens[i++]);
        for (let s = 1; s <= 16; s++) {
          const t = s / 16;
          const mt = 1 - t;
          points.push({
            x: mt * mt * cx + 2 * mt * t * qx + t * t * nx,
            y: mt * mt * cy + 2 * mt * t * qy + t * t * ny,
          });
        }
        cx = nx;
        cy = ny;
      } else if (cmd === 'C') {
        const c1x = Number(tokens[i++]);
        const c1y = Number(tokens[i++]);
        const c2x = Number(tokens[i++]);
        const c2y = Number(tokens[i++]);
        const nx = Number(tokens[i++]);
        const ny = Number(tokens[i++]);
        for (let s = 1; s <= 20; s++) {
          const t = s / 20;
          const mt = 1 - t;
          points.push({
            x: mt * mt * mt * cx + 3 * mt * mt * t * c1x + 3 * mt * t * t * c2x + t * t * t * nx,
            y: mt * mt * mt * cy + 3 * mt * mt * t * c1y + 3 * mt * t * t * c2y + t * t * t * ny,
          });
        }
        cx = nx;
        cy = ny;
      }
    }
    return points;
  }

  function pointInsideNode(
    pt: { x: number; y: number },
    node: { x: number; y: number; width: number; height: number },
  ): boolean {
    return (
      pt.x > node.x + 1 &&
      pt.x < node.x + node.width - 1 &&
      pt.y > node.y + 1 &&
      pt.y < node.y + node.height - 1
    );
  }

  it('routes skip-wave edges around intermediate wave cards, expands width when needed, and places labels on the clear bypass lane', () => {
    const skipCatalog: CatalogTable[] = [
      makeCatalogTable('billing', 'customer_accounts'),
      makeCatalogTable('billing', 'invoice_headers', [
        {
          constraint_name: 'fk_invoices_customer',
          columns: ['customer_account_id'],
          referenced_schema: 'billing',
          referenced_table: 'customer_accounts',
          referenced_columns: ['id'],
        },
      ]),
      makeCatalogTable('billing', 'payment_ledger_entries', [
        {
          constraint_name: 'fk_ledger_invoice',
          columns: ['invoice_id'],
          referenced_schema: 'billing',
          referenced_table: 'invoice_headers',
          referenced_columns: ['id'],
        },
      ]),
    ];
    const skipTables: PolicyTableRule[] = [
      makeTableRule('billing', 'customer_accounts'),
      makeTableRule('billing', 'invoice_headers'),
      makeTableRule('billing', 'payment_ledger_entries'),
    ];
    const basePreview = buildSubsetGraphPreview(skipTables, skipCatalog, {
      targets: [
        { target_schema: 'billing', target_table: 'customer_accounts', sample_percent: 10 },
      ],
      seed_ref: 'seed-v1',
      lookup_mode: 'referenced_only',
      cycle_break_edges: [],
      virtual_foreign_keys: [],
    });
    const skipPreview = buildSubsetGraphPreview(skipTables, skipCatalog, {
      targets: [
        { target_schema: 'billing', target_table: 'customer_accounts', sample_percent: 10 },
      ],
      seed_ref: 'seed-v1',
      lookup_mode: 'referenced_only',
      cycle_break_edges: [],
      virtual_foreign_keys: [
        {
          name: 'vfk_ledger_account',
          child_schema: 'billing',
          child_table: 'payment_ledger_entries',
          child_columns: ['account_id'],
          parent_schema: 'billing',
          parent_table: 'customer_accounts',
          parent_columns: ['id'],
        },
      ],
    });

    const baseLayout = layoutSubsetGraph(basePreview);
    const skipLayout = layoutSubsetGraph(skipPreview);

    const middleNode = skipLayout.nodesById.get('billing.invoice_headers')!;
    const skipEdge = skipLayout.edges.find(
      (e) =>
        e.fromId === 'billing.customer_accounts' && e.toId === 'billing.payment_ledger_entries',
    );
    expect(skipEdge).toBeDefined();

    // Sampled path points must stay strictly outside the intermediate wave node box.
    const samples = sampleSvgPath(skipEdge!.path);
    expect(samples.length).toBeGreaterThan(10);
    for (const pt of samples) {
      expect(pointInsideNode(pt, middleNode)).toBe(false);
    }

    // Label sits along the clear bypass lane outside the intermediate card bounds.
    expect(
      skipEdge!.labelX < middleNode.x || skipEdge!.labelX > middleNode.x + middleNode.width,
    ).toBe(true);
    // Canvas width expands to accommodate the outer bypass lane cleanly.
    expect(skipLayout.width).toBeGreaterThan(baseLayout.width);
  });

  it('staggers multiple parallel skip-wave edges on the same side into distinct lane offsets and label positions', () => {
    const skipCatalog: CatalogTable[] = [
      makeCatalogTable('billing', 'customer_accounts'),
      makeCatalogTable('billing', 'invoice_headers', [
        {
          constraint_name: 'fk_invoices_customer',
          columns: ['customer_account_id'],
          referenced_schema: 'billing',
          referenced_table: 'customer_accounts',
          referenced_columns: ['id'],
        },
      ]),
      makeCatalogTable('billing', 'payment_ledger_entries', [
        {
          constraint_name: 'fk_ledger_invoice',
          columns: ['invoice_id'],
          referenced_schema: 'billing',
          referenced_table: 'invoice_headers',
          referenced_columns: ['id'],
        },
        {
          constraint_name: 'fk_ledger_customer_direct',
          columns: ['customer_account_id'],
          referenced_schema: 'billing',
          referenced_table: 'customer_accounts',
          referenced_columns: ['id'],
        },
      ]),
    ];
    const skipTables: PolicyTableRule[] = [
      makeTableRule('billing', 'customer_accounts'),
      makeTableRule('billing', 'invoice_headers'),
      makeTableRule('billing', 'payment_ledger_entries'),
    ];
    const preview = buildSubsetGraphPreview(skipTables, skipCatalog, {
      targets: [
        { target_schema: 'billing', target_table: 'customer_accounts', sample_percent: 10 },
      ],
      seed_ref: 'seed-v1',
      lookup_mode: 'referenced_only',
      cycle_break_edges: [],
      virtual_foreign_keys: [
        {
          name: 'vfk_ledger_account',
          child_schema: 'billing',
          child_table: 'payment_ledger_entries',
          child_columns: ['account_id'],
          parent_schema: 'billing',
          parent_table: 'customer_accounts',
          parent_columns: ['id'],
        },
      ],
    });

    const layout = layoutSubsetGraph(preview);
    const middleNode = layout.nodesById.get('billing.invoice_headers')!;
    const skipEdges = layout.edges.filter(
      (e) =>
        e.fromId === 'billing.customer_accounts' && e.toId === 'billing.payment_ledger_entries',
    );
    expect(skipEdges).toHaveLength(2);

    for (const edge of skipEdges) {
      for (const pt of sampleSvgPath(edge.path)) {
        expect(pointInsideNode(pt, middleNode)).toBe(false);
      }
    }

    // Parallel skip-wave edges on the same side must stagger into distinct lane X and label Y positions.
    expect(Math.abs(skipEdges[0]!.labelX - skipEdges[1]!.labelX)).toBeGreaterThanOrEqual(24);
    expect(Math.abs(skipEdges[0]!.labelY - skipEdges[1]!.labelY)).toBeGreaterThanOrEqual(20);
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
