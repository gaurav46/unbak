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
    const collisions = detectDestinationCollisions(
      rows,
      'sink-1',
      'analytics',
      'clickhouse',
      [otherPipe],
      map,
    );
    expect(collisions).toHaveLength(1);
    expect(collisions[0]?.pipelineName).toBe('orders-existing-ch');
    expect(collisions[0]?.target).toBe('staging_public.stg_orders');
  });
});
