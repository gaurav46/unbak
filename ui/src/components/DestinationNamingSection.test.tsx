import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import type { DestinationNamespaceMode, Pipeline, SinkRecord } from '../api/types';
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
});
