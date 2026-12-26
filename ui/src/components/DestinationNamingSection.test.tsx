import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import type { DestinationNamespaceMode, Pipeline, SinkRecord } from '../api/types';
import * as destinationNamingLib from '../lib/destinationNaming';
import type { DestinationNamingDraft } from '../lib/destinationNaming';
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
});
