import { describe, expect, it } from 'vitest';

import type { Pipeline } from '../api/types';
import {
  buildSiblingDestinationIndex,
  defaultNamespaceModeForSink,
  detectDestinationCollisions,
  resolveDestinationTarget,
  validateDestinationNamingDraft,
} from './destinationNaming';

describe('destinationNaming', () => {
  it('defaults ClickHouse to destination_defined and Iceberg to source_defined', () => {
    expect(defaultNamespaceModeForSink({ kind: 'clickhouse' } as never)).toBe(
      'destination_defined',
    );
    expect(defaultNamespaceModeForSink({ kind: 'iceberg' } as never)).toBe('source_defined');
    expect(defaultNamespaceModeForSink(null)).toBeNull();
    expect(defaultNamespaceModeForSink(undefined)).toBeNull();
  });

  it('does not apply ClickHouse defaults or schema flattening when sink metadata is unavailable', () => {
    const row = resolveDestinationTarget(
      { schema_name: 'public', table_name: 'orders' },
      { mode: null, format: '', tablePrefix: 'stg_' },
      'default',
      null,
    );
    expect(row.error).toBeNull();
    expect(row.destinationNamespace).toBe('');
    expect(row.destinationTable).toBe('stg_orders');

    const validation = validateDestinationNamingDraft(
      { mode: null, format: '', tablePrefix: 'stg_' },
      [{ schema_name: 'public', table_name: 'orders' }],
      'default',
      null,
    );
    expect(validation.isValid).toBe(true);
    expect(validation.formatError).toBeNull();
    expect(validation.prefixError).toBeNull();
    expect(validation.rowErrors).toEqual([]);

    const invalidPrefix = validateDestinationNamingDraft(
      { mode: null, format: '', tablePrefix: '../bad' },
      [{ schema_name: 'public', table_name: 'orders' }],
      'default',
      null,
    );
    expect(invalidPrefix.isValid).toBe(false);
    expect(invalidPrefix.prefixError).toMatch(/forbidden/i);
  });

  it('resolves custom template with ${SOURCE_NAMESPACE} and table prefix', () => {
    const row = resolveDestinationTarget(
      { schema_name: 'billing', table_name: 'invoices' },
      { mode: 'custom', format: 'staging_${SOURCE_NAMESPACE}', tablePrefix: 'stg_' },
      'analytics',
      'clickhouse',
    );
    expect(row.error).toBeNull();
    expect(row.destinationNamespace).toBe('staging_billing');
    expect(row.destinationTable).toBe('stg_invoices');
  });

  it('falls back to sink default namespace when source schema is empty', () => {
    const row = resolveDestinationTarget(
      { schema_name: '', table_name: 'orders' },
      { mode: 'custom', format: 'staging_${SOURCE_NAMESPACE}', tablePrefix: '' },
      'analytics',
      'clickhouse',
    );
    expect(row.error).toBeNull();
    expect(row.destinationNamespace).toBe('staging_analytics');
    expect(row.destinationTable).toBe('orders');
  });

  it('rejects path traversal, SQL punctuation, and oversized resolved identifiers', () => {
    const tables = [{ schema_name: 'public', table_name: 'orders' }];

    const traversal = validateDestinationNamingDraft(
      { mode: 'custom', format: '../etc', tablePrefix: '' },
      tables,
      'analytics',
      'clickhouse',
    );
    expect(traversal.isValid).toBe(false);
    expect(traversal.formatError).toMatch(/forbidden/i);

    const sqlChars = validateDestinationNamingDraft(
      { mode: 'custom', format: 'analytics;drop', tablePrefix: '' },
      tables,
      'analytics',
      'clickhouse',
    );
    expect(sqlChars.isValid).toBe(false);

    const oversized = validateDestinationNamingDraft(
      { mode: 'destination_defined', format: '', tablePrefix: 'p'.repeat(250) },
      tables,
      'analytics',
      'clickhouse',
    );
    expect(oversized.isValid).toBe(false);
    expect(oversized.rowErrors.length).toBeGreaterThan(0);
  });

  it('detects cross-pipeline target collisions on the same sink', () => {
    const rows = [
      resolveDestinationTarget(
        { schema_name: 'public', table_name: 'orders' },
        { mode: 'custom', format: 'staging_${SOURCE_NAMESPACE}', tablePrefix: 'stg_' },
        'analytics',
        'clickhouse',
      ),
    ];
    const otherPipe = {
      id: 'pipe-2',
      name: 'orders-existing-ch',
      sink_id: 'sink-1',
      policy_id: 'pol-1',
      policy_version: 3,
      destination_namespace_mode: 'custom',
      destination_namespace_format: 'staging_${SOURCE_NAMESPACE}',
      destination_table_prefix: 'stg_',
    } as Pipeline;

    const map = new Map([['pol-1:3', [{ schema_name: 'public', table_name: 'orders' }]]]);
    const report = detectDestinationCollisions(
      rows,
      'sink-1',
      'analytics',
      'clickhouse',
      [otherPipe],
      map,
    );
    expect(report.crossPipelineCollisions).toHaveLength(1);
    expect(report.crossPipelineCollisions[0]?.pipelineName).toBe('orders-existing-ch');
    expect(report.crossPipelineCollisions[0]?.target).toBe('staging_public.stg_orders');
    expect(report.intraPipelineDuplicates).toHaveLength(0);
    expect(report.checkedSiblingCount).toBe(1);
    expect(report.uncheckedSiblingCount).toBe(0);
    expect(report.totalSiblingCount).toBe(1);
  });

  it('prepends tablePrefix before {schema}_{table} in ClickHouse destination_defined mode', () => {
    const nonDefault = resolveDestinationTarget(
      { schema_name: 'public', table_name: 'orders' },
      { mode: 'destination_defined', format: '', tablePrefix: 'stg_' },
      'analytics',
      'clickhouse',
    );
    expect(nonDefault.error).toBeNull();
    expect(nonDefault.destinationNamespace).toBe('analytics');
    expect(nonDefault.destinationTable).toBe('stg_public_orders');

    const matchingDefault = resolveDestinationTarget(
      { schema_name: 'analytics', table_name: 'orders' },
      { mode: 'destination_defined', format: '', tablePrefix: 'stg_' },
      'analytics',
      'clickhouse',
    );
    expect(matchingDefault.error).toBeNull();
    expect(matchingDefault.destinationNamespace).toBe('analytics');
    expect(matchingDefault.destinationTable).toBe('stg_orders');
  });

  it('detects 255-character overflow on ClickHouse prefixed {schema}_{table} targets', () => {
    // prefix (240) + table (10) = 250 <= 255, but prefix (240) + schema (6) + '_' + table (10) = 257 > 255
    const result = validateDestinationNamingDraft(
      { mode: 'destination_defined', format: '', tablePrefix: 'p'.repeat(240) },
      [{ schema_name: 'public', table_name: 't'.repeat(10) }],
      'analytics',
      'clickhouse',
    );
    expect(result.isValid).toBe(false);
    expect(result.rowErrors).toHaveLength(1);
    expect(result.rowErrors[0]).toMatch(/255/);
  });

  it('falls back to source_defined for null sibling namespace mode on Iceberg sinks', () => {
    const rows = [
      resolveDestinationTarget(
        { schema_name: 'billing', table_name: 'invoices' },
        { mode: 'source_defined', format: '', tablePrefix: '' },
        'lakehouse',
        'iceberg',
      ),
    ];
    const icebergSibling = {
      id: 'pipe-iceberg-1',
      name: 'billing-iceberg',
      sink_id: 'sink-iceberg-1',
      policy_id: 'pol-ice',
      policy_version: 1,
      destination_namespace_mode: null as unknown as Pipeline['destination_namespace_mode'],
      destination_namespace_format: null,
      destination_table_prefix: null,
    } as Pipeline;

    const map = new Map([['pol-ice:1', [{ schema_name: 'billing', table_name: 'invoices' }]]]);
    const report = detectDestinationCollisions(
      rows,
      'sink-iceberg-1',
      'lakehouse',
      'iceberg',
      [icebergSibling],
      map,
    );
    expect(report.crossPipelineCollisions).toHaveLength(1);
    expect(report.crossPipelineCollisions[0]?.target).toBe('billing.invoices');
    expect(report.crossPipelineCollisions[0]?.pipelineName).toBe('billing-iceberg');
    expect(report.checkedSiblingCount).toBe(1);
    expect(report.uncheckedSiblingCount).toBe(0);
  });

  it('detects intra-pipeline duplicate targets and tracks unchecked sibling pipelines', () => {
    // Both tables resolve to analytics.stg_public_orders in ClickHouse destination_defined mode:
    // public.orders -> analytics.stg_public_orders
    // analytics.public_orders -> analytics.stg_public_orders
    const rows = [
      resolveDestinationTarget(
        { schema_name: 'public', table_name: 'orders' },
        { mode: 'destination_defined', format: '', tablePrefix: 'stg_' },
        'analytics',
        'clickhouse',
      ),
      resolveDestinationTarget(
        { schema_name: 'analytics', table_name: 'public_orders' },
        { mode: 'destination_defined', format: '', tablePrefix: 'stg_' },
        'analytics',
        'clickhouse',
      ),
    ];

    const loadedSibling = {
      id: 'pipe-loaded',
      name: 'loaded-sibling',
      sink_id: 'sink-ch-1',
      policy_id: 'pol-loaded',
      policy_version: 2,
      destination_namespace_mode: 'destination_defined',
      destination_namespace_format: null,
      destination_table_prefix: 'other_',
    } as Pipeline;
    const missingSibling = {
      id: 'pipe-missing',
      name: 'missing-sibling',
      sink_id: 'sink-ch-1',
      policy_id: 'pol-missing',
      policy_version: 1,
      destination_namespace_mode: 'destination_defined',
      destination_namespace_format: null,
      destination_table_prefix: 'stg_',
    } as Pipeline;

    const map = new Map([['pol-loaded:2', [{ schema_name: 'billing', table_name: 'invoices' }]]]);
    const report = detectDestinationCollisions(
      rows,
      'sink-ch-1',
      'analytics',
      'clickhouse',
      [loadedSibling, missingSibling],
      map,
    );

    expect(report.intraPipelineDuplicates).toEqual([
      {
        target: 'analytics.stg_public_orders',
        sourceTables: ['public.orders', 'analytics.public_orders'],
      },
    ]);
    expect(report.crossPipelineCollisions).toHaveLength(0);
    expect(report.checkedSiblingCount).toBe(1);
    expect(report.uncheckedSiblingCount).toBe(1);
    expect(report.totalSiblingCount).toBe(2);
  });

  it('matches unindexed detectDestinationCollisions output when given a pre-built sibling index', () => {
    const draft = {
      mode: 'destination_defined' as const,
      format: '',
      tablePrefix: 'stg_',
    };
    const currentTables = [
      { schema_name: 'public', table_name: 'orders' },
      { schema_name: 'analytics', table_name: 'public_orders' },
      { schema_name: 'billing', table_name: 'invoices' },
    ];
    const rows = currentTables.map((t) =>
      resolveDestinationTarget(t, draft, 'analytics', 'clickhouse'),
    );

    const selfPipe = {
      id: 'pipe-self',
      name: 'self-pipeline',
      sink_id: 'sink-ch-1',
      policy_id: 'pol-self',
      policy_version: 1,
      destination_namespace_mode: 'destination_defined',
      destination_namespace_format: null,
      destination_table_prefix: 'stg_',
    } as Pipeline;
    const siblingA = {
      id: 'pipe-a',
      name: 'sibling-a',
      sink_id: 'sink-ch-1',
      policy_id: 'pol-a',
      policy_version: 1,
      destination_namespace_mode: 'destination_defined',
      destination_namespace_format: null,
      destination_table_prefix: 'stg_',
    } as Pipeline;
    const siblingB = {
      id: 'pipe-b',
      name: 'sibling-b',
      sink_id: 'sink-ch-1',
      policy_id: 'pol-b',
      policy_version: 2,
      destination_namespace_mode: 'destination_defined',
      destination_namespace_format: null,
      destination_table_prefix: 'stg_',
    } as Pipeline;
    const uncheckedSibling = {
      id: 'pipe-unchecked',
      name: 'sibling-unchecked',
      sink_id: 'sink-ch-1',
      policy_id: 'pol-missing',
      policy_version: 1,
      destination_namespace_mode: 'destination_defined',
      destination_namespace_format: null,
      destination_table_prefix: 'stg_',
    } as Pipeline;
    const otherSinkPipe = {
      id: 'pipe-other-sink',
      name: 'other-sink',
      sink_id: 'sink-other',
      policy_id: 'pol-a',
      policy_version: 1,
      destination_namespace_mode: 'destination_defined',
      destination_namespace_format: null,
      destination_table_prefix: 'stg_',
    } as Pipeline;

    const otherPipelines = [selfPipe, siblingA, siblingB, uncheckedSibling, otherSinkPipe];
    const policyTablesByKey = new Map([
      ['pol-self:1', [{ schema_name: 'public', table_name: 'orders' }]],
      [
        'pol-a:1',
        [
          { schema_name: 'public', table_name: 'orders' },
          // Second table resolving to the same target in siblingA should deduplicate
          { schema_name: 'analytics', table_name: 'public_orders' },
          { schema_name: 'billing', table_name: 'invoices' },
        ],
      ],
      ['pol-b:2', [{ schema_name: 'public', table_name: 'orders' }]],
    ]);

    const unindexed = detectDestinationCollisions(
      rows,
      'sink-ch-1',
      'analytics',
      'clickhouse',
      otherPipelines,
      policyTablesByKey,
      'pipe-self',
    );
    const index = buildSiblingDestinationIndex(
      'sink-ch-1',
      'analytics',
      'clickhouse',
      otherPipelines,
      policyTablesByKey,
      'pipe-self',
    );
    const indexed = detectDestinationCollisions(
      rows,
      'sink-ch-1',
      'analytics',
      'clickhouse',
      otherPipelines,
      policyTablesByKey,
      'pipe-self',
      index,
    );

    expect(indexed).toEqual(unindexed);
    expect(indexed.checkedSiblingCount).toBe(2);
    expect(indexed.uncheckedSiblingCount).toBe(1);
    expect(indexed.totalSiblingCount).toBe(3);
    expect(indexed.intraPipelineDuplicates).toEqual([
      {
        target: 'analytics.stg_public_orders',
        sourceTables: ['public.orders', 'analytics.public_orders'],
      },
    ]);
    // Preserves otherPipelines order per target (sibling-a before sibling-b)
    expect(indexed.crossPipelineCollisions.map((c) => `${c.target}:${c.pipelineId}`)).toEqual([
      'analytics.stg_public_orders:pipe-a',
      'analytics.stg_public_orders:pipe-b',
      'analytics.stg_billing_invoices:pipe-a',
    ]);
  });

  it('handles null/empty sinkId and zero valid current targets identically with a pre-built index', () => {
    const sibling = {
      id: 'pipe-sib',
      name: 'sibling-1',
      sink_id: 'sink-ch-1',
      policy_id: 'pol-1',
      policy_version: 1,
      destination_namespace_mode: 'destination_defined',
      destination_namespace_format: null,
      destination_table_prefix: 'stg_',
    } as Pipeline;
    const unchecked = {
      id: 'pipe-unchecked',
      name: 'sibling-2',
      sink_id: 'sink-ch-1',
      policy_id: 'pol-missing',
      policy_version: 1,
      destination_namespace_mode: 'destination_defined',
      destination_namespace_format: null,
      destination_table_prefix: 'stg_',
    } as Pipeline;
    const policyTablesByKey = new Map([
      ['pol-1:1', [{ schema_name: 'public', table_name: 'orders' }]],
    ]);

    const emptyNullIndex = buildSiblingDestinationIndex(
      null,
      'analytics',
      'clickhouse',
      [sibling, unchecked],
      policyTablesByKey,
    );
    expect(emptyNullIndex.collisionsByTarget.size).toBe(0);
    expect(emptyNullIndex.checkedSiblingCount).toBe(0);
    expect(emptyNullIndex.uncheckedSiblingCount).toBe(0);
    expect(emptyNullIndex.totalSiblingCount).toBe(0);

    const emptyStrIndex = buildSiblingDestinationIndex(
      '',
      'analytics',
      'clickhouse',
      [sibling, unchecked],
      policyTablesByKey,
    );
    expect(emptyStrIndex.collisionsByTarget.size).toBe(0);
    expect(emptyStrIndex.totalSiblingCount).toBe(0);

    const dupRows = [
      resolveDestinationTarget(
        { schema_name: 'public', table_name: 'orders' },
        { mode: 'destination_defined', format: '', tablePrefix: 'stg_' },
        'analytics',
        'clickhouse',
      ),
      resolveDestinationTarget(
        { schema_name: 'analytics', table_name: 'public_orders' },
        { mode: 'destination_defined', format: '', tablePrefix: 'stg_' },
        'analytics',
        'clickhouse',
      ),
    ];
    const noSinkReport = detectDestinationCollisions(
      dupRows,
      null,
      'analytics',
      'clickhouse',
      [sibling, unchecked],
      policyTablesByKey,
      undefined,
      emptyNullIndex,
    );
    expect(noSinkReport.crossPipelineCollisions).toEqual([]);
    expect(noSinkReport.intraPipelineDuplicates).toHaveLength(1);
    expect(noSinkReport.totalSiblingCount).toBe(0);

    // Zero valid targets (all errored rows): must still preserve sibling counts from the index
    const erroredRows = [
      resolveDestinationTarget(
        { schema_name: 'public', table_name: 'bad;table' },
        { mode: 'destination_defined', format: '', tablePrefix: '' },
        'analytics',
        'clickhouse',
      ),
    ];
    expect(erroredRows[0]?.error).not.toBeNull();

    const index = buildSiblingDestinationIndex(
      'sink-ch-1',
      'analytics',
      'clickhouse',
      [sibling, unchecked],
      policyTablesByKey,
    );
    const unindexedEmptyTargets = detectDestinationCollisions(
      erroredRows,
      'sink-ch-1',
      'analytics',
      'clickhouse',
      [sibling, unchecked],
      policyTablesByKey,
    );
    const indexedEmptyTargets = detectDestinationCollisions(
      erroredRows,
      'sink-ch-1',
      'analytics',
      'clickhouse',
      [sibling, unchecked],
      policyTablesByKey,
      undefined,
      index,
    );
    expect(indexedEmptyTargets).toEqual(unindexedEmptyTargets);
    expect(indexedEmptyTargets.crossPipelineCollisions).toEqual([]);
    expect(indexedEmptyTargets.checkedSiblingCount).toBe(1);
    expect(indexedEmptyTargets.uncheckedSiblingCount).toBe(1);
    expect(indexedEmptyTargets.totalSiblingCount).toBe(2);
  });

  it('reuses resolvedRows in validateDestinationNamingDraft while preserving exact rowErrors formatting', () => {
    const draft = {
      mode: 'destination_defined' as const,
      format: '',
      tablePrefix: 'p'.repeat(240),
    };
    const tables = [
      { schema_name: ' public ', table_name: ` ${'t'.repeat(10)} ` },
      { schema_name: 'analytics', table_name: 'ok' },
    ];
    const resolvedRows = tables.map((t) =>
      resolveDestinationTarget(t, draft, 'analytics', 'clickhouse'),
    );

    const withoutCache = validateDestinationNamingDraft(draft, tables, 'analytics', 'clickhouse');
    const withCache = validateDestinationNamingDraft(
      draft,
      tables,
      'analytics',
      'clickhouse',
      resolvedRows,
    );

    expect(withCache).toEqual(withoutCache);
    expect(withCache.isValid).toBe(false);
    expect(withCache.rowErrors).toHaveLength(1);
    expect(withCache.rowErrors[0]).toMatch(/^ public \. t{10} : /);
  });

  it('benchmarks pre-indexed keystroke work over 50 sibling pipelines x 100 tables across 20 keystrokes', () => {
    const siblingCount = 50;
    const tablesPerPipeline = 100;
    const keystrokeCount = 20;

    const currentTables = Array.from({ length: tablesPerPipeline }, (_, t) => ({
      schema_name: `src_${t % 5}`,
      table_name: `table_${t}`,
    }));

    const otherPipelines: Pipeline[] = [];
    const policyTablesByKey = new Map<
      string,
      readonly { schema_name: string; table_name: string }[]
    >();

    for (let s = 0; s < siblingCount; s += 1) {
      const policyId = `pol-sib-${s}`;
      otherPipelines.push({
        id: `pipe-sib-${s}`,
        name: `sibling-${s}`,
        sink_id: 'sink-bench',
        policy_id: policyId,
        policy_version: 1,
        destination_namespace_mode: 'destination_defined',
        destination_namespace_format: null,
        destination_table_prefix: s === 0 ? 'pref_19_' : `sib${s}_`,
      } as Pipeline);
      policyTablesByKey.set(
        `${policyId}:1`,
        Array.from({ length: tablesPerPipeline }, (_, t) => ({
          schema_name: `src_${t % 5}`,
          table_name: `table_${t}`,
        })),
      );
    }

    const drafts = Array.from({ length: keystrokeCount }, (_, k) => ({
      mode: 'destination_defined' as const,
      format: '',
      tablePrefix: `pref_${k}_`,
    }));

    const unindexedStart = performance.now();
    const unindexedResults = drafts.map((draft) => {
      const validation = validateDestinationNamingDraft(
        draft,
        currentTables,
        'analytics',
        'clickhouse',
      );
      const previewRows = currentTables.map((t) =>
        resolveDestinationTarget(t, draft, 'analytics', 'clickhouse'),
      );
      const report = detectDestinationCollisions(
        previewRows,
        'sink-bench',
        'analytics',
        'clickhouse',
        otherPipelines,
        policyTablesByKey,
      );
      return { validation, report };
    });
    const unindexedElapsedMs = performance.now() - unindexedStart;

    const siblingIndex = buildSiblingDestinationIndex(
      'sink-bench',
      'analytics',
      'clickhouse',
      otherPipelines,
      policyTablesByKey,
    );

    const indexedStart = performance.now();
    const indexedResults = drafts.map((draft) => {
      const previewRows = currentTables.map((t) =>
        resolveDestinationTarget(t, draft, 'analytics', 'clickhouse'),
      );
      const validation = validateDestinationNamingDraft(
        draft,
        currentTables,
        'analytics',
        'clickhouse',
        previewRows,
      );
      const report = detectDestinationCollisions(
        previewRows,
        'sink-bench',
        'analytics',
        'clickhouse',
        otherPipelines,
        policyTablesByKey,
        undefined,
        siblingIndex,
      );
      return { validation, report };
    });
    const indexedElapsedMs = performance.now() - indexedStart;

    expect(indexedResults).toEqual(unindexedResults);
    expect(indexedResults[keystrokeCount - 1]?.report.crossPipelineCollisions).toHaveLength(
      tablesPerPipeline,
    );
    expect(indexedElapsedMs).toBeLessThan(unindexedElapsedMs);
  });
});
