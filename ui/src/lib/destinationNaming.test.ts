import { describe, expect, it } from 'vitest';

import type { Pipeline } from '../api/types';
import {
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
});
