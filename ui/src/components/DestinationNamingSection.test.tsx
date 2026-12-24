import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { Pipeline, SinkRecord } from '../api/types';
import { DestinationNamingSection } from './DestinationNamingSection';

const CLICKHOUSE_SINK = {
  id: 'sink-ch-1',
  name: 'analytics-clickhouse',
  kind: 'clickhouse',
  object_store_url: null,
  config: { database: 'analytics' },
  secret_id: null,
  created_by: null,
  created_at: '2026-12-01T00:00:00Z',
} satisfies SinkRecord;

const TABLES = [
  { schema_name: 'public', table_name: 'orders' },
  { schema_name: 'billing', table_name: 'invoices' },
];

describe('DestinationNamingSection', () => {
  it('renders 3-way namespace mode selector and live ClickHouse preview targets', () => {
    const onChange = vi.fn();
    render(
      <DestinationNamingSection
        idPrefix="test-pipe"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{
          mode: 'custom',
          format: 'staging_${SOURCE_NAMESPACE}',
          tablePrefix: 'stg_',
        }}
        onChange={onChange}
      />,
    );

    expect(screen.getByText('Destination naming')).toBeInTheDocument();
    expect(screen.getByText('sink: analytics-clickhouse')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Sink default' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(screen.getByRole('radio', { name: 'Mirror source schema' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(screen.getByRole('radio', { name: 'Custom template' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByText('staging_public.stg_orders')).toBeInTheDocument();
    expect(screen.getByText('staging_billing.stg_invoices')).toBeInTheDocument();
    expect(screen.getByText(/No collisions on sink/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: 'Mirror source schema' }));
    expect(onChange).toHaveBeenCalledWith({
      mode: 'source_defined',
      format: 'staging_${SOURCE_NAMESPACE}',
      tablePrefix: 'stg_',
    });
  });

  it('surfaces inline validation error for path traversal and collision warning for duplicate targets', () => {
    const otherPipe = {
      id: 'pipe-other',
      name: 'existing-orders-ch',
      sink_id: 'sink-ch-1',
      policy_id: 'pol-1',
      policy_version: 2,
      destination_namespace_mode: 'custom',
      destination_namespace_format: 'staging_${SOURCE_NAMESPACE}',
      destination_table_prefix: 'stg_',
    } as Pipeline;

    const { rerender } = render(
      <DestinationNamingSection
        idPrefix="test-pipe"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{
          mode: 'custom',
          format: '../etc',
          tablePrefix: '',
        }}
        onChange={vi.fn()}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent(/forbidden/i);

    rerender(
      <DestinationNamingSection
        idPrefix="test-pipe"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{
          mode: 'custom',
          format: 'staging_${SOURCE_NAMESPACE}',
          tablePrefix: 'stg_',
        }}
        onChange={vi.fn()}
        otherPipelines={[otherPipe]}
        policyTablesByKey={new Map([['pol-1:2', TABLES]])}
      />,
    );

    expect(screen.getByRole('status')).toHaveTextContent(/Target collision on sink/i);
    expect(screen.getByRole('status')).toHaveTextContent(/existing-orders-ch/);
  });

  it('renders neutral unassigned/empty states without a false green no-collisions badge', () => {
    const { rerender } = render(
      <DestinationNamingSection
        idPrefix="test-pipe"
        sink={null}
        tables={TABLES}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: '' }}
        onChange={vi.fn()}
      />,
    );

    expect(screen.getByText(/Select a policy with an assigned sink/i)).toBeInTheDocument();
    expect(screen.queryByText(/No collisions on sink/i)).not.toBeInTheDocument();

    rerender(
      <DestinationNamingSection
        idPrefix="test-pipe"
        sink={CLICKHOUSE_SINK}
        tables={[]}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: '' }}
        onChange={vi.fn()}
      />,
    );

    expect(screen.getByText(/No source tables selected/i)).toBeInTheDocument();
    expect(screen.queryByText(/No collisions on sink/i)).not.toBeInTheDocument();
  });

  it('renders loading state while active or sibling policy tables are fetching', () => {
    const { rerender } = render(
      <DestinationNamingSection
        idPrefix="test-pipe"
        sink={CLICKHOUSE_SINK}
        tables={[]}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: 'stg_' }}
        onChange={vi.fn()}
        isTablesLoading
      />,
    );

    expect(screen.getAllByText(/Loading policy tables/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/No collisions on sink/i)).not.toBeInTheDocument();

    rerender(
      <DestinationNamingSection
        idPrefix="test-pipe"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: 'stg_' }}
        onChange={vi.fn()}
        isSiblingTablesLoading
      />,
    );

    expect(
      screen.getByText(/Checking sibling pipelines on sink analytics-clickhouse/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/No collisions on sink/i)).not.toBeInTheDocument();
  });

  it('renders incomplete check warning with Retry action on partial sibling load or query error', () => {
    const onRetry = vi.fn();
    const siblingPipe = {
      id: 'pipe-sib-1',
      name: 'billing-ch',
      sink_id: 'sink-ch-1',
      policy_id: 'pol-missing',
      policy_version: 4,
      destination_namespace_mode: 'destination_defined',
      destination_namespace_format: null,
      destination_table_prefix: 'stg_',
    } as Pipeline;

    const { rerender } = render(
      <DestinationNamingSection
        idPrefix="test-pipe"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: 'stg_' }}
        onChange={vi.fn()}
        otherPipelines={[siblingPipe]}
        policyTablesByKey={new Map()}
        siblingTablesError={new Error('network error')}
        onRetry={onRetry}
      />,
    );

    expect(screen.getByRole('status')).toHaveTextContent(
      /Collision check incomplete on sink analytics-clickhouse \(1 of 1 sibling pipeline unchecked\)/i,
    );
    expect(screen.queryByText(/No collisions on sink/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <DestinationNamingSection
        idPrefix="test-pipe"
        sink={CLICKHOUSE_SINK}
        tables={[]}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: '' }}
        onChange={vi.fn()}
        tablesError={new Error('export failed')}
        onRetry={onRetry}
      />,
    );

    expect(screen.getByRole('status')).toHaveTextContent(
      /Unable to load policy tables to check collisions on sink analytics-clickhouse/i,
    );
    expect(screen.queryByText(/No collisions on sink/i)).not.toBeInTheDocument();
  });

  it('highlights ClickHouse prefixed cross-pipeline and intra-pipeline collisions with sibling coverage caption', () => {
    const siblingPipe = {
      id: 'pipe-other',
      name: 'existing-orders-ch',
      sink_id: 'sink-ch-1',
      policy_id: 'pol-other',
      policy_version: 3,
      destination_namespace_mode: 'destination_defined',
      destination_namespace_format: null,
      destination_table_prefix: 'stg_',
    } as Pipeline;

    render(
      <DestinationNamingSection
        idPrefix="test-pipe"
        sink={CLICKHOUSE_SINK}
        tables={[
          { schema_name: 'public', table_name: 'orders' },
          { schema_name: 'analytics', table_name: 'public_orders' },
          { schema_name: 'billing', table_name: 'invoices' },
        ]}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: 'stg_' }}
        onChange={vi.fn()}
        otherPipelines={[siblingPipe]}
        policyTablesByKey={
          new Map([['pol-other:3', [{ schema_name: 'public', table_name: 'orders' }]]])
        }
      />,
    );

    expect(screen.getAllByText('analytics.stg_public_orders')).toHaveLength(2);
    expect(screen.getByText('analytics.stg_billing_invoices')).toBeInTheDocument();
    expect(screen.getAllByText('Collision: existing-orders-ch')).toHaveLength(2);
    expect(screen.getAllByText('Duplicate target')).toHaveLength(2);
    expect(screen.getByRole('status')).toHaveTextContent(/existing-orders-ch/);
    expect(screen.getByRole('status')).toHaveTextContent(/Duplicate targets within this policy/i);
    expect(
      screen.getByText(
        (_content, el) =>
          el?.tagName === 'SPAN' &&
          /Checked 1 of 1 sibling pipeline on analytics-clickhouse/i.test(el.textContent ?? ''),
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/No collisions on sink/i)).not.toBeInTheDocument();
  });
});
