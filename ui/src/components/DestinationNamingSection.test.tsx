import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import type { DestinationNamespaceMode, Pipeline, SinkRecord } from '../api/types';
import * as destinationNamingLib from '../lib/destinationNaming';
import type { DestinationNamingDraft } from '../lib/destinationNaming';
import { DestinationNamingSection } from './DestinationNamingSection';
import { ModalDialog } from './ModalDialog';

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

    const formatError = document.getElementById('test-pipe-namespace-format-error');
    expect(formatError).toBeInTheDocument();
    expect(formatError).toHaveAttribute('aria-live', 'polite');
    expect(formatError).toHaveAttribute('aria-atomic', 'true');
    expect(formatError).not.toHaveAttribute('role', 'alert');
    expect(formatError).toHaveTextContent(/forbidden/i);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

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

  it('links the Namespace mode label to the radiogroup and applies roving tabIndex with non-color cues', () => {
    render(
      <DestinationNamingSection
        idPrefix="test-pipe"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{
          mode: 'source_defined',
          format: '',
          tablePrefix: '',
        }}
        onChange={vi.fn()}
      />,
    );

    const radiogroup = screen.getByRole('radiogroup', { name: 'Namespace mode' });
    expect(radiogroup).toHaveAttribute('aria-labelledby', 'test-pipe-namespace-mode-label');
    expect(document.getElementById('test-pipe-namespace-mode-label')).toHaveTextContent(
      'Namespace mode',
    );

    const sinkDefault = screen.getByRole('radio', { name: 'Sink default' });
    const mirrorSource = screen.getByRole('radio', { name: 'Mirror source schema' });
    const customTemplate = screen.getByRole('radio', { name: 'Custom template' });

    expect(sinkDefault).toHaveAttribute('tabindex', '-1');
    expect(mirrorSource).toHaveAttribute('tabindex', '0');
    expect(customTemplate).toHaveAttribute('tabindex', '-1');

    expect(mirrorSource).toHaveClass('font-semibold');
    const selectedIcon = mirrorSource.querySelector('svg');
    expect(selectedIcon).toBeInTheDocument();
    expect(selectedIcon).toHaveAttribute('aria-hidden', 'true');

    expect(sinkDefault).not.toHaveClass('font-semibold');
    expect(sinkDefault.querySelector('svg')).not.toBeInTheDocument();
    expect(customTemplate).not.toHaveClass('font-semibold');
    expect(customTemplate.querySelector('svg')).not.toBeInTheDocument();
  });

  it('falls back roving tabIndex to the first option when draft.mode is unrecognized', () => {
    render(
      <DestinationNamingSection
        idPrefix="test-pipe"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{
          mode: 'unknown_mode' as DestinationNamespaceMode,
          format: '',
          tablePrefix: '',
        }}
        onChange={vi.fn()}
      />,
    );

    expect(screen.getByRole('radio', { name: 'Sink default' })).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('radio', { name: 'Mirror source schema' })).toHaveAttribute(
      'tabindex',
      '-1',
    );
    expect(screen.getByRole('radio', { name: 'Custom template' })).toHaveAttribute(
      'tabindex',
      '-1',
    );
  });

  it('supports arrow-key navigation with wrap-around and keeps focus when custom template mounts format field', () => {
    function StatefulHarness() {
      const [draft, setDraft] = useState<DestinationNamingDraft>({
        mode: 'destination_defined',
        format: '',
        tablePrefix: '',
      });
      return (
        <DestinationNamingSection
          idPrefix="kbd-pipe"
          sink={CLICKHOUSE_SINK}
          tables={TABLES}
          draft={draft}
          onChange={setDraft}
        />
      );
    }

    render(<StatefulHarness />);

    const sinkDefault = screen.getByRole('radio', { name: 'Sink default' });
    const mirrorSource = screen.getByRole('radio', { name: 'Mirror source schema' });
    const customTemplate = screen.getByRole('radio', { name: 'Custom template' });

    sinkDefault.focus();
    expect(sinkDefault).toHaveFocus();

    // ArrowRight: Sink default -> Mirror source schema
    fireEvent.keyDown(sinkDefault, { key: 'ArrowRight' });
    expect(mirrorSource).toHaveAttribute('aria-checked', 'true');
    expect(mirrorSource).toHaveAttribute('tabindex', '0');
    expect(sinkDefault).toHaveAttribute('tabindex', '-1');
    expect(mirrorSource).toHaveFocus();
    expect(mirrorSource.querySelector('svg')).toBeInTheDocument();

    // ArrowDown: Mirror source schema -> Custom template (mounts Namespace format field, keeps focus)
    fireEvent.keyDown(mirrorSource, { key: 'ArrowDown' });
    expect(customTemplate).toHaveAttribute('aria-checked', 'true');
    expect(customTemplate).toHaveAttribute('tabindex', '0');
    expect(customTemplate).toHaveFocus();
    expect(screen.getByLabelText('Namespace format')).toBeInTheDocument();

    // ArrowRight wraps: Custom template -> Sink default
    fireEvent.keyDown(customTemplate, { key: 'ArrowRight' });
    expect(sinkDefault).toHaveAttribute('aria-checked', 'true');
    expect(sinkDefault).toHaveFocus();
    expect(screen.queryByLabelText('Namespace format')).not.toBeInTheDocument();

    // ArrowLeft wraps: Sink default -> Custom template
    fireEvent.keyDown(sinkDefault, { key: 'ArrowLeft' });
    expect(customTemplate).toHaveAttribute('aria-checked', 'true');
    expect(customTemplate).toHaveFocus();

    // ArrowUp: Custom template -> Mirror source schema
    fireEvent.keyDown(customTemplate, { key: 'ArrowUp' });
    expect(mirrorSource).toHaveAttribute('aria-checked', 'true');
    expect(mirrorSource).toHaveFocus();
  });

  it('ignores arrow keys when disabled', () => {
    const onChange = vi.fn();
    render(
      <DestinationNamingSection
        idPrefix="disabled-pipe"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{
          mode: 'destination_defined',
          format: '',
          tablePrefix: '',
        }}
        onChange={onChange}
        disabled
      />,
    );

    const sinkDefault = screen.getByRole('radio', { name: 'Sink default' });
    fireEvent.keyDown(sinkDefault, { key: 'ArrowRight' });
    fireEvent.keyDown(sinkDefault, { key: 'ArrowDown' });
    fireEvent.keyDown(sinkDefault, { key: 'ArrowLeft' });
    fireEvent.keyDown(sinkDefault, { key: 'ArrowUp' });

    expect(onChange).not.toHaveBeenCalled();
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

  it('renders loading indicators while sink metadata or sibling pipeline list is loading', () => {
    const { rerender } = render(
      <DestinationNamingSection
        idPrefix="test-pipe"
        sink={null}
        expectedSinkId="sink-ch-1"
        isSinkLoading
        tables={TABLES}
        draft={{ mode: null, format: '', tablePrefix: '' }}
        onChange={vi.fn()}
      />,
    );

    expect(screen.getByText('sink: loading…')).toBeInTheDocument();
    expect(screen.queryByText('sink: unassigned')).not.toBeInTheDocument();
    expect(screen.getByText('Destination target')).toBeInTheDocument();
    expect(screen.getByText(/Loading sink metadata/i)).toBeInTheDocument();
    expect(screen.queryByText(/No collisions on sink/i)).not.toBeInTheDocument();

    rerender(
      <DestinationNamingSection
        idPrefix="test-pipe"
        sink={CLICKHOUSE_SINK}
        expectedSinkId="sink-ch-1"
        isPipelinesLoading
        tables={TABLES}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: '' }}
        onChange={vi.fn()}
      />,
    );

    expect(
      screen.getByText(/Loading sibling pipelines on sink analytics-clickhouse/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/No collisions on sink/i)).not.toBeInTheDocument();
  });

  it('renders unavailable sink warning, neutral Destination target header, and Retry recovery when sinkError is set', () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <DestinationNamingSection
        idPrefix="test-pipe"
        sink={null}
        expectedSinkId="sink-ice-1"
        sinkError={new Error('sinks unavailable')}
        tables={TABLES}
        draft={{ mode: null, format: '', tablePrefix: 'stg_' }}
        onChange={vi.fn()}
        onRetry={onRetry}
      />,
    );

    expect(screen.getByText('sink: unavailable')).toBeInTheDocument();
    expect(screen.queryByText('sink: unassigned')).not.toBeInTheDocument();
    expect(screen.getByText('Destination target')).toBeInTheDocument();
    expect(screen.queryByText('ClickHouse target')).not.toBeInTheDocument();
    expect(screen.getByText(/2 tables · Unverified/i)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/Sink metadata unavailable/i);
    expect(screen.queryByText(/No collisions on sink/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <DestinationNamingSection
        idPrefix="test-pipe"
        sink={{
          ...CLICKHOUSE_SINK,
          id: 'sink-ice-1',
          name: 'lakehouse-iceberg',
          kind: 'iceberg',
          config: { namespace: 'lake' },
        }}
        expectedSinkId="sink-ice-1"
        sinkError={null}
        tables={TABLES}
        draft={{ mode: 'source_defined', format: '', tablePrefix: 'stg_' }}
        onChange={vi.fn()}
        onRetry={onRetry}
      />,
    );

    expect(screen.getByText('sink: lakehouse-iceberg')).toBeInTheDocument();
    expect(screen.getByText('Iceberg target')).toBeInTheDocument();
    expect(screen.getByText(/No collisions on sink/i)).toBeInTheDocument();
  });

  it('renders amber unverified warning with Retry when pipelinesError is set and never shows a green badge', () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <DestinationNamingSection
        idPrefix="test-pipe"
        sink={CLICKHOUSE_SINK}
        expectedSinkId={CLICKHOUSE_SINK.id}
        pipelinesError={new Error('pipelines unavailable')}
        tables={TABLES}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: 'stg_' }}
        onChange={vi.fn()}
        onRetry={onRetry}
      />,
    );

    expect(screen.getByText(/2 tables · Unverified/i)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(
      /Collision check unavailable on sink analytics-clickhouse\. Unable to load sibling pipelines\./i,
    );
    expect(screen.queryByText(/No collisions on sink/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <DestinationNamingSection
        idPrefix="test-pipe"
        sink={CLICKHOUSE_SINK}
        expectedSinkId={CLICKHOUSE_SINK.id}
        pipelinesError={null}
        tables={TABLES}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: 'stg_' }}
        onChange={vi.fn()}
        onRetry={onRetry}
      />,
    );

    expect(screen.getByText(/No collisions on sink/i)).toBeInTheDocument();
  });

  it('does not rerun detectDestinationCollisions when parent re-renders with unrelated state and stable policyTablesByKey', () => {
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
    const otherPipelines = [siblingPipe];
    const policyTablesByKey = new Map([
      ['pol-other:3', [{ schema_name: 'public', table_name: 'orders' }]],
    ]);
    const stableDraft: DestinationNamingDraft = {
      mode: 'destination_defined',
      format: '',
      tablePrefix: 'stg_',
    };
    const onChange = vi.fn();
    const collisionSpy = vi.spyOn(destinationNamingLib, 'detectDestinationCollisions');

    try {
      function ParentForm() {
        const [pipelineName, setPipelineName] = useState('initial-name');
        return (
          <div>
            <input
              aria-label="Pipeline name"
              value={pipelineName}
              onChange={(e) => setPipelineName(e.target.value)}
            />
            <DestinationNamingSection
              idPrefix="stable-test"
              sink={CLICKHOUSE_SINK}
              tables={TABLES}
              draft={stableDraft}
              onChange={onChange}
              otherPipelines={otherPipelines}
              policyTablesByKey={policyTablesByKey}
            />
          </div>
        );
      }

      render(<ParentForm />);
      expect(collisionSpy).toHaveBeenCalledTimes(1);

      const input = screen.getByLabelText('Pipeline name');
      fireEvent.change(input, { target: { value: 'renamed-1' } });
      fireEvent.change(input, { target: { value: 'renamed-2' } });
      fireEvent.change(input, { target: { value: 'renamed-3' } });

      expect(collisionSpy).toHaveBeenCalledTimes(1);
    } finally {
      collisionSpy.mockRestore();
    }
  });

  it('exposes visible namespace mode descriptions via aria-describedby without native title tooltips', () => {
    const { rerender } = render(
      <DestinationNamingSection
        idPrefix="a11y-mode"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: '' }}
        onChange={vi.fn()}
      />,
    );

    const radiogroup = screen.getByRole('radiogroup', { name: 'Namespace mode' });
    expect(radiogroup).toHaveAttribute('aria-describedby', 'a11y-mode-namespace-mode-description');

    const descriptionEl = document.getElementById('a11y-mode-namespace-mode-description');
    expect(descriptionEl).toBeInTheDocument();
    expect(descriptionEl).toHaveTextContent(
      'Write tables into the sink default database or namespace.',
    );

    for (const radio of screen.getAllByRole('radio')) {
      expect(radio).not.toHaveAttribute('title');
    }

    rerender(
      <DestinationNamingSection
        idPrefix="a11y-mode"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{ mode: 'source_defined', format: '', tablePrefix: '' }}
        onChange={vi.fn()}
      />,
    );
    expect(descriptionEl).toHaveTextContent(
      'Preserve each source table schema as the destination namespace.',
    );

    rerender(
      <DestinationNamingSection
        idPrefix="a11y-mode"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{ mode: 'custom', format: '', tablePrefix: '' }}
        onChange={vi.fn()}
      />,
    );
    expect(descriptionEl).toHaveTextContent(
      'Route tables using a custom identifier or ${SOURCE_NAMESPACE} template.',
    );

    // Falls back to tabStopMode (first option) when draft.mode is null or unrecognized.
    rerender(
      <DestinationNamingSection
        idPrefix="a11y-mode"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{ mode: null, format: '', tablePrefix: '' }}
        onChange={vi.fn()}
      />,
    );
    expect(descriptionEl).toHaveTextContent(
      'Write tables into the sink default database or namespace.',
    );

    rerender(
      <DestinationNamingSection
        idPrefix="a11y-mode"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{ mode: 'unknown_mode' as DestinationNamespaceMode, format: '', tablePrefix: '' }}
        onChange={vi.fn()}
      />,
    );
    expect(descriptionEl).toHaveTextContent(
      'Write tables into the sink default database or namespace.',
    );
  });

  it('wraps the preview table in a focusable ScrollableRegion with scoped column headers and keeps overflow footer outside scroll track', () => {
    const manyTables = Array.from({ length: 8 }, (_, idx) => ({
      schema_name: 'analytics_warehouse',
      table_name: `very_long_unspaced_source_table_identifier_${idx + 1}`,
    }));

    render(
      <DestinationNamingSection
        idPrefix="a11y-table"
        sink={CLICKHOUSE_SINK}
        tables={manyTables}
        draft={{ mode: 'source_defined', format: '', tablePrefix: 'stg_' }}
        onChange={vi.fn()}
      />,
    );

    const heading = document.getElementById('a11y-table-preview-heading');
    expect(heading).toHaveTextContent('Resolved destination preview');

    const scrollRegion = screen.getByRole('region', { name: 'Resolved destination preview' });
    expect(scrollRegion).toHaveAttribute('aria-labelledby', 'a11y-table-preview-heading');
    expect(scrollRegion).toHaveAttribute('tabindex', '0');
    expect(scrollRegion).toHaveClass('overflow-x-auto');

    const table = screen.getByRole('table', { name: 'Resolved destination preview' });
    expect(scrollRegion).toContainElement(table);

    const headers = screen.getAllByRole('columnheader');
    expect(headers).toHaveLength(2);
    expect(headers[0]).toHaveTextContent('Source table');
    expect(headers[0]).toHaveAttribute('scope', 'col');
    expect(headers[1]).toHaveTextContent('ClickHouse target');
    expect(headers[1]).toHaveAttribute('scope', 'col');

    const overflowToggle = screen.getByRole('button', { name: /Show all 8 tables \(2 more\)/i });
    expect(overflowToggle).toHaveAttribute('aria-expanded', 'false');
    expect(overflowToggle).not.toHaveAttribute('aria-controls');
    expect(scrollRegion).toHaveAttribute('id', 'a11y-table-preview-table-region');
    expect(scrollRegion).not.toContainElement(overflowToggle);
  });

  it('maintains a single persistent polite live status region across loading, clean, collision, and combined collision-plus-incomplete states', () => {
    const siblingColliding = {
      id: 'pipe-other',
      name: 'existing-orders-ch',
      sink_id: 'sink-ch-1',
      policy_id: 'pol-other',
      policy_version: 2,
      destination_namespace_mode: 'destination_defined',
      destination_namespace_format: null,
      destination_table_prefix: 'stg_',
    } as Pipeline;

    const siblingUnchecked = {
      id: 'pipe-unchecked',
      name: 'unchecked-billing-ch',
      sink_id: 'sink-ch-1',
      policy_id: 'pol-missing',
      policy_version: 1,
      destination_namespace_mode: 'destination_defined',
      destination_namespace_format: null,
      destination_table_prefix: 'stg_',
    } as Pipeline;

    const { rerender } = render(
      <DestinationNamingSection
        idPrefix="a11y-live"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: 'stg_' }}
        onChange={vi.fn()}
        isSiblingTablesLoading
      />,
    );

    const statusNodesLoading = screen.getAllByRole('status');
    expect(statusNodesLoading).toHaveLength(1);
    const liveStatus = statusNodesLoading[0]!;
    expect(liveStatus).toHaveAttribute('aria-live', 'polite');
    expect(liveStatus).toHaveAttribute('aria-atomic', 'true');
    expect(liveStatus).toHaveTextContent(
      /Checking sibling pipelines on sink analytics-clickhouse/i,
    );

    // Transition to verified clean — same persistent DOM node.
    rerender(
      <DestinationNamingSection
        idPrefix="a11y-live"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: 'stg_' }}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status')).toBe(liveStatus);
    expect(liveStatus).toHaveTextContent(/No collisions on sink analytics-clickhouse/i);

    // Transition to collision-only — same persistent DOM node, no nested role="status".
    rerender(
      <DestinationNamingSection
        idPrefix="a11y-live"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: 'stg_' }}
        onChange={vi.fn()}
        otherPipelines={[siblingColliding]}
        policyTablesByKey={
          new Map([['pol-other:2', [{ schema_name: 'public', table_name: 'orders' }]]])
        }
      />,
    );
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status')).toBe(liveStatus);
    expect(liveStatus).toHaveTextContent(/Target collision on sink analytics-clickhouse/i);

    // Transition to combined collision + incomplete check — both warnings live inside the single region.
    rerender(
      <DestinationNamingSection
        idPrefix="a11y-live"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: 'stg_' }}
        onChange={vi.fn()}
        otherPipelines={[siblingColliding, siblingUnchecked]}
        policyTablesByKey={
          new Map([['pol-other:2', [{ schema_name: 'public', table_name: 'orders' }]]])
        }
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status')).toBe(liveStatus);
    expect(liveStatus).toHaveTextContent(/Target collision on sink analytics-clickhouse/i);
    expect(liveStatus).toHaveTextContent(
      /Collision check incomplete on sink analytics-clickhouse \(1 of 2 sibling pipelines unchecked\)/i,
    );
  });

  it('resolves current tables once per keystroke and does not re-index sibling tables while typing', () => {
    const siblingPipelines: Pipeline[] = Array.from({ length: 5 }, (_, i) => ({
      id: `pipe-sib-${i}`,
      name: `sibling-${i}`,
      sink_id: 'sink-ch-1',
      policy_id: `pol-sib-${i}`,
      policy_version: 1,
      destination_namespace_mode: 'destination_defined',
      destination_namespace_format: null,
      destination_table_prefix: `sib${i}_`,
    })) as Pipeline[];
    const policyTablesByKey = new Map(
      siblingPipelines.map((p) => [
        `${p.policy_id}:${p.policy_version}`,
        [
          { schema_name: 'public', table_name: 'orders' },
          { schema_name: 'billing', table_name: 'invoices' },
          { schema_name: 'crm', table_name: 'accounts' },
        ],
      ]),
    );

    const resolveSpy = vi.spyOn(destinationNamingLib, 'resolveDestinationTarget');
    const indexSpy = vi.spyOn(destinationNamingLib, 'buildSiblingDestinationIndex');

    try {
      function StatefulTypingHarness() {
        const [draft, setDraft] = useState<DestinationNamingDraft>({
          mode: 'custom',
          format: 'staging_${SOURCE_NAMESPACE}',
          tablePrefix: '',
        });
        return (
          <DestinationNamingSection
            idPrefix="typing-test"
            sink={CLICKHOUSE_SINK}
            tables={TABLES}
            draft={draft}
            onChange={setDraft}
            otherPipelines={siblingPipelines}
            policyTablesByKey={policyTablesByKey}
          />
        );
      }

      render(<StatefulTypingHarness />);
      expect(indexSpy).toHaveBeenCalledTimes(1);
      expect(resolveSpy).toHaveBeenCalledTimes(TABLES.length);

      indexSpy.mockClear();
      resolveSpy.mockClear();

      const prefixInput = screen.getByLabelText('Table prefix');
      const keystrokes = ['s', 'st', 'stg', 'stg_'];
      for (const value of keystrokes) {
        fireEvent.change(prefixInput, { target: { value } });
      }

      expect(indexSpy).not.toHaveBeenCalled();
      expect(resolveSpy).toHaveBeenCalledTimes(TABLES.length * keystrokes.length);
      expect(screen.getByText('staging_public.stg_orders')).toBeInTheDocument();
    } finally {
      resolveSpy.mockRestore();
      indexSpy.mockRestore();
    }
  });

  it('keeps sibling index and collision memo stable across unrelated parent re-renders when otherPipelines is omitted', () => {
    const stableDraft: DestinationNamingDraft = {
      mode: 'destination_defined',
      format: '',
      tablePrefix: 'stg_',
    };
    const onChange = vi.fn();
    const indexSpy = vi.spyOn(destinationNamingLib, 'buildSiblingDestinationIndex');
    const collisionSpy = vi.spyOn(destinationNamingLib, 'detectDestinationCollisions');

    try {
      function ParentWithoutOtherPipelines() {
        const [label, setLabel] = useState('initial');
        return (
          <div>
            <input
              aria-label="Unrelated label"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
            <DestinationNamingSection
              idPrefix="omitted-siblings"
              sink={CLICKHOUSE_SINK}
              tables={TABLES}
              draft={stableDraft}
              onChange={onChange}
            />
          </div>
        );
      }

      render(<ParentWithoutOtherPipelines />);
      expect(indexSpy).toHaveBeenCalledTimes(1);
      expect(collisionSpy).toHaveBeenCalledTimes(1);

      const input = screen.getByLabelText('Unrelated label');
      fireEvent.change(input, { target: { value: 'updated-1' } });
      fireEvent.change(input, { target: { value: 'updated-2' } });

      expect(indexSpy).toHaveBeenCalledTimes(1);
      expect(collisionSpy).toHaveBeenCalledTimes(1);
    } finally {
      indexSpy.mockRestore();
      collisionSpy.mockRestore();
    }
  });

  it('prioritizes errored rows first and colliding rows second above the 6-row preview cap while preserving original order and allowing expand/collapse', () => {
    const tenTables = [
      { schema_name: 'crm', table_name: 'accounts' }, // 0: clean
      { schema_name: 'crm', table_name: 'contacts' }, // 1: clean
      { schema_name: 'crm', table_name: 'deals' }, // 2: clean
      { schema_name: 'crm', table_name: 'events' }, // 3: clean
      { schema_name: 'crm', table_name: 'notes' }, // 4: clean
      { schema_name: 'crm', table_name: 'tasks' }, // 5: clean
      { schema_name: 'public', table_name: 'orders' }, // 6: colliding (1st)
      { schema_name: 'billing', table_name: '2026_invoices' }, // 7: error (1st)
      { schema_name: 'public', table_name: 'customers' }, // 8: colliding (2nd)
      { schema_name: 'ops', table_name: 'audit-log' }, // 9: error (2nd)
    ];

    const siblingPipe = {
      id: 'pipe-other',
      name: 'existing-orders-ch',
      sink_id: 'sink-ch-1',
      policy_id: 'pol-other',
      policy_version: 2,
      destination_namespace_mode: 'custom',
      destination_namespace_format: 'staging_${SOURCE_NAMESPACE}',
      destination_table_prefix: '',
    } as Pipeline;

    render(
      <DestinationNamingSection
        idPrefix="prio-test"
        sink={CLICKHOUSE_SINK}
        tables={tenTables}
        draft={{
          mode: 'custom',
          format: 'staging_${SOURCE_NAMESPACE}',
          tablePrefix: '',
        }}
        onChange={vi.fn()}
        otherPipelines={[siblingPipe]}
        policyTablesByKey={
          new Map([
            [
              'pol-other:2',
              [
                { schema_name: 'public', table_name: 'orders' },
                { schema_name: 'public', table_name: 'customers' },
              ],
            ],
          ])
        }
      />,
    );

    // Initially shows 6 rows: 2 errors (in original order), 2 collisions (in original order), 2 clean rows.
    const collapsedRows = screen.getAllByRole('row').slice(1);
    expect(collapsedRows).toHaveLength(6);
    expect(collapsedRows[0]).toHaveTextContent('billing.2026_invoices');
    expect(collapsedRows[0]).toHaveClass('bg-rose-50/80', 'border-l-2', 'border-l-rose-600');
    expect(collapsedRows[1]).toHaveTextContent('ops.audit-log');
    expect(collapsedRows[1]).toHaveClass('bg-rose-50/80', 'border-l-2', 'border-l-rose-600');
    expect(collapsedRows[2]).toHaveTextContent('public.orders');
    expect(collapsedRows[2]).toHaveClass('bg-amber-50/70', 'border-l-2', 'border-l-amber-600');
    expect(collapsedRows[3]).toHaveTextContent('public.customers');
    expect(collapsedRows[3]).toHaveClass('bg-amber-50/70', 'border-l-2', 'border-l-amber-600');
    expect(collapsedRows[4]).toHaveTextContent('crm.accounts');
    expect(collapsedRows[5]).toHaveTextContent('crm.contacts');

    const scrollRegion = screen.getByRole('region', { name: 'Resolved destination preview' });
    expect(scrollRegion).not.toHaveClass('max-h-96');

    // Expand to inspect all 10 tables inside a vertically bounded scroll container.
    const toggleBtn = screen.getByRole('button', { name: /Show all 10 tables \(4 more\)/i });
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggleBtn);

    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
    expect(toggleBtn).toHaveTextContent('Show fewer tables');
    expect(scrollRegion).toHaveClass('max-h-96', 'overflow-y-auto');

    const expandedRows = screen.getAllByRole('row').slice(1);
    expect(expandedRows).toHaveLength(10);
    expect(expandedRows[9]).toHaveTextContent('crm.tasks');

    // Collapse back to 6 rows.
    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getAllByRole('row').slice(1)).toHaveLength(6);
    expect(scrollRegion).not.toHaveClass('max-h-96');
  });

  it('lists all row validation errors in a persistent polite live region with an inline toggle when more than three errors exist', () => {
    const twoErrorTables = [
      { schema_name: 'billing', table_name: '2026_invoices' },
      { schema_name: 'ops', table_name: 'audit-log' },
    ];

    const { rerender } = render(
      <DestinationNamingSection
        idPrefix="err-test"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{ mode: 'custom', format: 'staging_${SOURCE_NAMESPACE}', tablePrefix: 'stg_' }}
        onChange={vi.fn()}
      />,
    );

    // Polite live regions for namespace format, table prefix, and row errors stay mounted before errors appear.
    const formatErrorRegion = document.getElementById('err-test-namespace-format-error');
    const prefixErrorRegion = document.getElementById('err-test-table-prefix-error');
    const rowErrorsRegion = document.getElementById('err-test-row-errors');
    expect(formatErrorRegion).toHaveAttribute('aria-live', 'polite');
    expect(formatErrorRegion).toHaveAttribute('aria-atomic', 'true');
    expect(prefixErrorRegion).toHaveAttribute('aria-live', 'polite');
    expect(prefixErrorRegion).toHaveAttribute('aria-atomic', 'true');
    expect(rowErrorsRegion).toHaveAttribute('aria-live', 'polite');
    expect(rowErrorsRegion).toHaveAttribute('aria-atomic', 'true');
    expect(rowErrorsRegion).toHaveTextContent('');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Invalid table prefix populates its persistent polite live region without mounting role="alert".
    rerender(
      <DestinationNamingSection
        idPrefix="err-test"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{ mode: 'custom', format: 'staging_${SOURCE_NAMESPACE}', tablePrefix: '../bad' }}
        onChange={vi.fn()}
      />,
    );
    expect(document.getElementById('err-test-table-prefix-error')).toBe(prefixErrorRegion);
    expect(prefixErrorRegion).toHaveTextContent(/forbidden/i);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    rerender(
      <DestinationNamingSection
        idPrefix="err-test"
        sink={CLICKHOUSE_SINK}
        tables={twoErrorTables}
        draft={{ mode: 'source_defined', format: '', tablePrefix: '' }}
        onChange={vi.fn()}
      />,
    );

    expect(document.getElementById('err-test-row-errors')).toBe(rowErrorsRegion);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(rowErrorsRegion).toHaveTextContent('2 table naming errors');
    expect(rowErrorsRegion).toHaveTextContent('billing.2026_invoices');
    expect(rowErrorsRegion).toHaveTextContent('ops.audit-log');
    expect(screen.queryByRole('button', { name: /Show all/i })).not.toBeInTheDocument();

    const fiveErrorTables = [
      { schema_name: 'billing', table_name: '2026_invoices' },
      { schema_name: 'ops', table_name: 'audit-log' },
      { schema_name: 'ops', table_name: 'bad-table-3' },
      { schema_name: 'ops', table_name: 'bad-table-4' },
      { schema_name: 'ops', table_name: 'bad-table-5' },
    ];

    rerender(
      <DestinationNamingSection
        idPrefix="err-test"
        sink={CLICKHOUSE_SINK}
        tables={fiveErrorTables}
        draft={{ mode: 'source_defined', format: '', tablePrefix: '' }}
        onChange={vi.fn()}
      />,
    );

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(rowErrorsRegion).toHaveTextContent('5 table naming errors');
    expect(rowErrorsRegion).toHaveTextContent('billing.2026_invoices');
    expect(rowErrorsRegion).toHaveTextContent('ops.audit-log');
    expect(rowErrorsRegion).toHaveTextContent('ops.bad-table-3');
    expect(rowErrorsRegion).not.toHaveTextContent('ops.bad-table-4');
    expect(rowErrorsRegion).not.toHaveTextContent('ops.bad-table-5');

    const errorToggle = screen.getByRole('button', { name: 'Show all 5 errors' });
    expect(errorToggle).toHaveAttribute('aria-expanded', 'false');
    expect(errorToggle).not.toHaveAttribute('aria-controls');

    fireEvent.click(errorToggle);
    expect(errorToggle).toHaveAttribute('aria-expanded', 'true');
    expect(errorToggle).toHaveAttribute('aria-controls', 'err-test-row-errors-list');
    expect(errorToggle).toHaveTextContent('Show fewer errors');
    expect(rowErrorsRegion).toHaveTextContent('ops.bad-table-4');
    expect(rowErrorsRegion).toHaveTextContent('ops.bad-table-5');

    fireEvent.click(errorToggle);
    expect(errorToggle).toHaveAttribute('aria-expanded', 'false');
    expect(rowErrorsRegion).not.toHaveTextContent('ops.bad-table-4');
  });

  it('provides accessible expand/collapse controls for cross-pipeline collisions and intra-pipeline duplicates inside the single live status region', () => {
    const collidingTables = [
      { schema_name: 'public', table_name: 't1' },
      { schema_name: 'public', table_name: 't2' },
      { schema_name: 'public', table_name: 't3' },
      { schema_name: 'public', table_name: 't4' },
      { schema_name: 'public', table_name: 't5' },
      // Intra-pipeline duplicates: in ClickHouse destination_defined mode on database 'analytics',
      // 'public.dup1' and 'analytics.public_dup1' both resolve to 'analytics.public_dup1'.
      { schema_name: 'public', table_name: 'dup1' },
      { schema_name: 'analytics', table_name: 'public_dup1' },
      { schema_name: 'public', table_name: 'dup2' },
      { schema_name: 'analytics', table_name: 'public_dup2' },
      { schema_name: 'public', table_name: 'dup3' },
      { schema_name: 'analytics', table_name: 'public_dup3' },
      { schema_name: 'public', table_name: 'dup4' },
      { schema_name: 'analytics', table_name: 'public_dup4' },
    ];

    const siblingPipe = {
      id: 'pipe-sib',
      name: 'existing-ch-pipe',
      sink_id: 'sink-ch-1',
      policy_id: 'pol-sib',
      policy_version: 1,
      destination_namespace_mode: 'destination_defined',
      destination_namespace_format: null,
      destination_table_prefix: '',
    } as Pipeline;

    render(
      <DestinationNamingSection
        idPrefix="coll-expand"
        sink={CLICKHOUSE_SINK}
        tables={collidingTables}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: '' }}
        onChange={vi.fn()}
        otherPipelines={[siblingPipe]}
        policyTablesByKey={
          new Map([
            [
              'pol-sib:1',
              [
                { schema_name: 'public', table_name: 't1' },
                { schema_name: 'public', table_name: 't2' },
                { schema_name: 'public', table_name: 't3' },
                { schema_name: 'public', table_name: 't4' },
                { schema_name: 'public', table_name: 't5' },
              ],
            ],
          ])
        }
      />,
    );

    expect(screen.getAllByRole('status')).toHaveLength(1);
    const liveStatus = screen.getByRole('status');

    // Cross-pipeline collisions: 5 total, 3 shown initially.
    expect(liveStatus).toHaveTextContent('analytics.public_t1');
    expect(liveStatus).toHaveTextContent('analytics.public_t3');
    expect(liveStatus).not.toHaveTextContent('analytics.public_t4');
    expect(liveStatus).not.toHaveTextContent('analytics.public_t5');

    const conflictsToggle = screen.getByRole('button', { name: 'Show all 5 conflicts' });
    expect(conflictsToggle).toHaveAttribute('aria-expanded', 'false');
    expect(conflictsToggle).not.toHaveAttribute('aria-controls');
    fireEvent.click(conflictsToggle);

    expect(conflictsToggle).toHaveAttribute('aria-expanded', 'true');
    expect(conflictsToggle).toHaveAttribute('aria-controls', 'coll-expand-cross-collisions-list');
    expect(conflictsToggle).toHaveTextContent('Show fewer conflicts');
    expect(liveStatus).toHaveTextContent('analytics.public_t4');
    expect(liveStatus).toHaveTextContent('analytics.public_t5');

    // Intra-pipeline duplicates: 4 total, 3 shown initially.
    expect(liveStatus).toHaveTextContent('analytics.public_dup1');
    expect(liveStatus).toHaveTextContent('analytics.public_dup3');
    expect(liveStatus).not.toHaveTextContent('analytics.public_dup4');

    const duplicatesToggle = screen.getByRole('button', { name: 'Show all 4 duplicate targets' });
    expect(duplicatesToggle).toHaveAttribute('aria-expanded', 'false');
    expect(duplicatesToggle).not.toHaveAttribute('aria-controls');
    fireEvent.click(duplicatesToggle);

    expect(duplicatesToggle).toHaveAttribute('aria-expanded', 'true');
    expect(duplicatesToggle).toHaveAttribute('aria-controls', 'coll-expand-intra-duplicates-list');
    expect(duplicatesToggle).toHaveTextContent('Show fewer duplicate targets');
    expect(liveStatus).toHaveTextContent('analytics.public_dup4');

    // Still a single persistent live status region.
    expect(screen.getAllByRole('status')).toHaveLength(1);
  });

  it('resets expanded state when switching policies and does not rerun memoized computations on expand/collapse', () => {
    const policyATables = Array.from({ length: 8 }, (_, idx) => ({
      schema_name: 'public',
      table_name: `policy_a_table_${idx + 1}`,
    }));
    const policyBTables = Array.from({ length: 8 }, (_, idx) => ({
      schema_name: 'billing',
      table_name: `policy_b_table_${idx + 1}`,
    }));
    const smallPolicyTables = [
      { schema_name: 'crm', table_name: 'accounts' },
      { schema_name: 'crm', table_name: 'contacts' },
    ];

    const stableDraft: DestinationNamingDraft = {
      mode: 'source_defined',
      format: '',
      tablePrefix: 'stg_',
    };
    const onChange = vi.fn();

    const resolveSpy = vi.spyOn(destinationNamingLib, 'resolveDestinationTarget');
    const indexSpy = vi.spyOn(destinationNamingLib, 'buildSiblingDestinationIndex');
    const collisionSpy = vi.spyOn(destinationNamingLib, 'detectDestinationCollisions');

    try {
      const { rerender } = render(
        <DestinationNamingSection
          idPrefix="reset-test"
          sink={CLICKHOUSE_SINK}
          tables={policyATables}
          draft={stableDraft}
          onChange={onChange}
        />,
      );

      resolveSpy.mockClear();
      indexSpy.mockClear();
      collisionSpy.mockClear();

      // Expand preview table and verify memoized functions do not rerun.
      const toggleBtn = screen.getByRole('button', { name: /Show all 8 tables \(2 more\)/i });
      fireEvent.click(toggleBtn);
      expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getAllByRole('row').slice(1)).toHaveLength(8);
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(indexSpy).not.toHaveBeenCalled();
      expect(collisionSpy).not.toHaveBeenCalled();

      // Switch to Policy B -> expanded state resets cleanly to collapsed.
      rerender(
        <DestinationNamingSection
          idPrefix="reset-test"
          sink={CLICKHOUSE_SINK}
          tables={policyBTables}
          draft={stableDraft}
          onChange={onChange}
        />,
      );
      const policyBToggle = screen.getByRole('button', { name: /Show all 8 tables \(2 more\)/i });
      expect(policyBToggle).toHaveAttribute('aria-expanded', 'false');
      expect(screen.getAllByRole('row').slice(1)).toHaveLength(6);

      // Expand Policy B, then shrink to a 2-table policy -> toggle disappears cleanly.
      fireEvent.click(policyBToggle);
      expect(screen.getAllByRole('row').slice(1)).toHaveLength(8);

      rerender(
        <DestinationNamingSection
          idPrefix="reset-test"
          sink={CLICKHOUSE_SINK}
          tables={smallPolicyTables}
          draft={stableDraft}
          onChange={onChange}
        />,
      );
      expect(
        screen.queryByRole('button', { name: /Show all|Show fewer/i }),
      ).not.toBeInTheDocument();
      expect(screen.getAllByRole('row').slice(1)).toHaveLength(2);
    } finally {
      resolveSpy.mockRestore();
      indexSpy.mockRestore();
      collisionSpy.mockRestore();
    }
  });

  it('wraps expanded row errors, cross-pipeline collisions, and intra-pipeline duplicates in keyboard-focusable ScrollableRegion landmarks without adding tab stops when collapsed', () => {
    const errorTables = [
      { schema_name: 'billing', table_name: '2026_invoices' },
      { schema_name: 'ops', table_name: 'audit-log' },
      { schema_name: 'ops', table_name: 'bad-table-3' },
      { schema_name: 'ops', table_name: 'bad-table-4' },
      { schema_name: 'ops', table_name: 'bad-table-5' },
    ];

    const collidingTables = [
      { schema_name: 'public', table_name: 't1' },
      { schema_name: 'public', table_name: 't2' },
      { schema_name: 'public', table_name: 't3' },
      { schema_name: 'public', table_name: 't4' },
      { schema_name: 'public', table_name: 't5' },
      { schema_name: 'public', table_name: 'dup1' },
      { schema_name: 'analytics', table_name: 'public_dup1' },
      { schema_name: 'public', table_name: 'dup2' },
      { schema_name: 'analytics', table_name: 'public_dup2' },
      { schema_name: 'public', table_name: 'dup3' },
      { schema_name: 'analytics', table_name: 'public_dup3' },
      { schema_name: 'public', table_name: 'dup4' },
      { schema_name: 'analytics', table_name: 'public_dup4' },
    ];

    const siblingPipe = {
      id: 'pipe-sib',
      name: 'existing-ch-pipe',
      sink_id: 'sink-ch-1',
      policy_id: 'pol-sib',
      policy_version: 1,
      destination_namespace_mode: 'destination_defined',
      destination_namespace_format: null,
      destination_table_prefix: '',
    } as Pipeline;

    const { container, rerender } = render(
      <DestinationNamingSection
        idPrefix="scroll-err"
        sink={CLICKHOUSE_SINK}
        tables={errorTables}
        draft={{ mode: 'source_defined', format: '', tablePrefix: '' }}
        onChange={vi.fn()}
      />,
    );

    // Collapsed row errors list does not add an extra focusable ScrollableRegion tab stop.
    expect(container.querySelectorAll('[role="region"][tabindex="0"]')).toHaveLength(1);
    expect(
      screen.getByRole('region', { name: 'Resolved destination preview' }),
    ).toBeInTheDocument();

    const rowErrorsToggle = screen.getByRole('button', { name: 'Show all 5 errors' });
    fireEvent.click(rowErrorsToggle);

    const rowErrorsRegion = screen.getByRole('region', { name: '5 table naming errors' });
    expect(rowErrorsRegion).toHaveAttribute('tabindex', '0');
    expect(rowErrorsRegion).toHaveClass('overflow-y-auto', 'max-h-48');
    expect(container.querySelectorAll('[role="region"][tabindex="0"]')).toHaveLength(2);
    const rowErrorsList = document.getElementById('scroll-err-row-errors-list');
    expect(rowErrorsList).not.toBeNull();
    expect(rowErrorsRegion).toContainElement(rowErrorsList);
    expect(rowErrorsToggle).toHaveAttribute('aria-controls', 'scroll-err-row-errors-list');

    fireEvent.click(rowErrorsToggle);
    expect(screen.queryByRole('region', { name: '5 table naming errors' })).not.toBeInTheDocument();
    expect(container.querySelectorAll('[role="region"][tabindex="0"]')).toHaveLength(1);

    rerender(
      <DestinationNamingSection
        idPrefix="scroll-coll"
        sink={CLICKHOUSE_SINK}
        tables={collidingTables}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: '' }}
        onChange={vi.fn()}
        otherPipelines={[siblingPipe]}
        policyTablesByKey={
          new Map([
            [
              'pol-sib:1',
              [
                { schema_name: 'public', table_name: 't1' },
                { schema_name: 'public', table_name: 't2' },
                { schema_name: 'public', table_name: 't3' },
                { schema_name: 'public', table_name: 't4' },
                { schema_name: 'public', table_name: 't5' },
              ],
            ],
          ])
        }
      />,
    );

    // Collapsed collision lists do not add extra tab stops.
    expect(container.querySelectorAll('[role="region"][tabindex="0"]')).toHaveLength(1);

    const conflictsToggle = screen.getByRole('button', { name: 'Show all 5 conflicts' });
    fireEvent.click(conflictsToggle);
    const crossRegion = screen.getByRole('region', {
      name: 'Target collision on sink analytics-clickhouse',
    });
    expect(crossRegion).toHaveAttribute('tabindex', '0');
    expect(crossRegion).toHaveClass('overflow-y-auto', 'max-h-48');
    expect(container.querySelectorAll('[role="region"][tabindex="0"]')).toHaveLength(2);
    const crossList = document.getElementById('scroll-coll-cross-collisions-list');
    expect(crossList).not.toBeNull();
    expect(crossRegion).toContainElement(crossList);
    expect(conflictsToggle).toHaveAttribute('aria-controls', 'scroll-coll-cross-collisions-list');

    const duplicatesToggle = screen.getByRole('button', { name: 'Show all 4 duplicate targets' });
    fireEvent.click(duplicatesToggle);
    const intraRegion = screen.getByRole('region', {
      name: 'Duplicate targets within this policy:',
    });
    expect(intraRegion).toHaveAttribute('tabindex', '0');
    expect(intraRegion).toHaveClass('overflow-y-auto', 'max-h-48');
    expect(container.querySelectorAll('[role="region"][tabindex="0"]')).toHaveLength(3);
    const intraList = document.getElementById('scroll-coll-intra-duplicates-list');
    expect(intraList).not.toBeNull();
    expect(intraRegion).toContainElement(intraList);
    expect(duplicatesToggle).toHaveAttribute('aria-controls', 'scroll-coll-intra-duplicates-list');

    // Collapsing removes both extra ScrollableRegion landmarks.
    fireEvent.click(conflictsToggle);
    fireEvent.click(duplicatesToggle);
    expect(container.querySelectorAll('[role="region"][tabindex="0"]')).toHaveLength(1);
  });

  it('preserves Retry focus while retrying and restores focus to the preview region when checking starts or incomplete check clears', () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <DestinationNamingSection
        idPrefix="retry-focus"
        sink={CLICKHOUSE_SINK}
        expectedSinkId={CLICKHOUSE_SINK.id}
        pipelinesError={new Error('pipelines unavailable')}
        tables={TABLES}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: '' }}
        onChange={vi.fn()}
        onRetry={onRetry}
        isRetrying={false}
      />,
    );

    const retryButton = screen.getByRole('button', { name: 'Retry' });
    retryButton.focus();
    expect(retryButton).toHaveFocus();

    fireEvent.click(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);

    // While isRetrying is true, ActionButton keeps focus with aria-disabled and aria-busy.
    rerender(
      <DestinationNamingSection
        idPrefix="retry-focus"
        sink={CLICKHOUSE_SINK}
        expectedSinkId={CLICKHOUSE_SINK.id}
        pipelinesError={new Error('pipelines unavailable')}
        tables={TABLES}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: '' }}
        onChange={vi.fn()}
        onRetry={onRetry}
        isRetrying
      />,
    );

    const retryingButton = screen.getByRole('button', { name: 'Retrying…' });
    expect(retryingButton).toBe(retryButton);
    expect(retryingButton).toHaveFocus();
    expect(retryingButton).not.toBeDisabled();
    expect(retryingButton).toHaveAttribute('aria-disabled', 'true');
    expect(retryingButton).toHaveAttribute('aria-busy', 'true');

    // Repeat click while retrying is ignored.
    fireEvent.click(retryingButton);
    expect(onRetry).toHaveBeenCalledTimes(1);

    // When isChecking becomes true, the Retry button unmounts and focus moves to previewTableRegionId.
    rerender(
      <DestinationNamingSection
        idPrefix="retry-focus"
        sink={CLICKHOUSE_SINK}
        expectedSinkId={CLICKHOUSE_SINK.id}
        pipelinesError={new Error('pipelines unavailable')}
        isPipelinesLoading
        tables={TABLES}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: '' }}
        onChange={vi.fn()}
        onRetry={onRetry}
        isRetrying
      />,
    );

    const previewRegion = document.getElementById('retry-focus-preview-table-region');
    expect(previewRegion).not.toBeNull();
    expect(previewRegion).toHaveFocus();

    // Return to incomplete-check state, click Retry, then clear hasIncompleteCheck directly.
    rerender(
      <DestinationNamingSection
        idPrefix="retry-focus"
        sink={CLICKHOUSE_SINK}
        expectedSinkId={CLICKHOUSE_SINK.id}
        pipelinesError={new Error('pipelines unavailable')}
        isPipelinesLoading={false}
        tables={TABLES}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: '' }}
        onChange={vi.fn()}
        onRetry={onRetry}
        isRetrying={false}
      />,
    );

    const retryButtonAgain = screen.getByRole('button', { name: 'Retry' });
    retryButtonAgain.focus();
    expect(retryButtonAgain).toHaveFocus();
    fireEvent.click(retryButtonAgain);
    expect(onRetry).toHaveBeenCalledTimes(2);

    rerender(
      <DestinationNamingSection
        idPrefix="retry-focus"
        sink={CLICKHOUSE_SINK}
        expectedSinkId={CLICKHOUSE_SINK.id}
        pipelinesError={null}
        isPipelinesLoading={false}
        tables={TABLES}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: '' }}
        onChange={vi.fn()}
        onRetry={onRetry}
        isRetrying={false}
      />,
    );

    expect(screen.queryByRole('button', { name: /Retry/i })).not.toBeInTheDocument();
    expect(previewRegion).toHaveFocus();
  });

  it('keeps Retry focus restoration inside an enclosing ModalDialog', () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <>
        <main id="main-content" tabIndex={-1}>
          Main page
        </main>
        <ModalDialog open onClose={vi.fn()} labelledBy="clone-modal-title">
          <h2 id="clone-modal-title">Clone pipeline</h2>
          <DestinationNamingSection
            idPrefix="modal-retry"
            sink={CLICKHOUSE_SINK}
            expectedSinkId={CLICKHOUSE_SINK.id}
            pipelinesError={new Error('pipelines unavailable')}
            tables={TABLES}
            draft={{ mode: 'destination_defined', format: '', tablePrefix: '' }}
            onChange={vi.fn()}
            onRetry={onRetry}
          />
        </ModalDialog>
      </>,
    );

    const retryButton = screen.getByRole('button', { name: 'Retry' });
    retryButton.focus();
    fireEvent.click(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <>
        <main id="main-content" tabIndex={-1}>
          Main page
        </main>
        <ModalDialog open onClose={vi.fn()} labelledBy="clone-modal-title">
          <h2 id="clone-modal-title">Clone pipeline</h2>
          <DestinationNamingSection
            idPrefix="modal-retry"
            sink={CLICKHOUSE_SINK}
            expectedSinkId={CLICKHOUSE_SINK.id}
            pipelinesError={null}
            tables={TABLES}
            draft={{ mode: 'destination_defined', format: '', tablePrefix: '' }}
            onChange={vi.fn()}
            onRetry={onRetry}
          />
        </ModalDialog>
      </>,
    );

    const previewRegion = document.getElementById('modal-retry-preview-table-region');
    expect(previewRegion).not.toBeNull();
    expect(previewRegion).toHaveFocus();
    expect(document.getElementById('main-content')).not.toHaveFocus();
  });

  it('renders destination metadata columns toggle with ClickHouse and Iceberg type previews', () => {
    const onToggle = vi.fn();
    const icebergSink = {
      ...CLICKHOUSE_SINK,
      id: 'sink-ice-1',
      name: 'lakehouse-iceberg',
      kind: 'iceberg',
      config: { namespace: 'lakehouse' },
    } satisfies SinkRecord;
    const { rerender } = render(
      <DestinationNamingSection
        idPrefix="meta-test"
        sink={CLICKHOUSE_SINK}
        tables={TABLES}
        draft={{ mode: 'destination_defined', format: '', tablePrefix: '' }}
        onChange={vi.fn()}
        includeMetadataColumns={false}
        onIncludeMetadataColumnsChange={onToggle}
      />,
    );

    const toggle = screen.getByRole('switch', { name: /destination metadata columns/i });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('No metadata columns appended')).toBeInTheDocument();
    expect(screen.getByText('_unbak_run_id')).toBeInTheDocument();
    expect(screen.getByText('_unbak_extracted_at')).toBeInTheDocument();
    expect(screen.getByText('String')).toBeInTheDocument();
    expect(screen.getByText("DateTime64(6, 'UTC')")).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledWith(true);

    rerender(
      <DestinationNamingSection
        idPrefix="meta-test"
        sink={icebergSink}
        tables={TABLES}
        draft={{ mode: 'source_defined', format: '', tablePrefix: '' }}
        onChange={vi.fn()}
        includeMetadataColumns={true}
        onIncludeMetadataColumnsChange={onToggle}
      />,
    );

    expect(screen.getByRole('switch', { name: /destination metadata columns/i })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByText('Includes 2 metadata columns per table')).toBeInTheDocument();
    expect(screen.getByText('string')).toBeInTheDocument();
    expect(screen.getByText('timestamp')).toBeInTheDocument();
  });
});
