import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { Run } from '../api/types';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { RunRejectedRecordsPanel } from './RunRejectedRecordsPanel';

function buildRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-dlq-test',
    pipeline_id: 'pipe-1',
    policy_version_id: 'pv-1',
    status: 'committed',
    started_at: '2026-06-01T10:00:00Z',
    finished_at: '2026-06-01T10:04:00Z',
    triggered_by: 'user-1',
    bytes_written: 1024000,
    data_committed: true,
    destination_targets: [],
    key_versions: {},
    partitions_completed: 2,
    partitions_total: 2,
    post_job_results: [],
    read_mode: 'streaming',
    rows_in: 120000,
    rows_out: 119958,
    rows_rejected: 42,
    rejection_reasons: {
      'Decimal overflow': 31,
      'Invalid UTF-8': 11,
    },
    dead_letter_policy: {
      mode: 'quarantine_continue',
      max_rejected_rows_per_partition: 500,
      uri_prefix: 's3://clinical-dlq-prod/unbak',
      encryption_key_id: 'dlq-kek',
      encryption_key_version: 3,
    },
    partitions: [
      {
        id: 'rp-1',
        run_id: 'run-dlq-test',
        table_schema: 'dbo',
        table_name: 'Encounters',
        partition_id: 'part-02',
        status: 'completed',
        attempts: 1,
        max_attempts: 3,
        spec: {},
        rows_rejected: 31,
        rejection_reasons: { 'Decimal overflow': 31 },
        dead_letter_artifacts: [
          {
            uri: 's3://clinical-dlq-prod/unbak/run-dlq-test/dbo.Encounters/part-02.parquet',
            row_count: 31,
            byte_size: 4301,
            key_id: 'dlq-kek',
            key_version: 3,
          },
        ],
      },
      {
        id: 'rp-2',
        run_id: 'run-dlq-test',
        table_schema: 'dbo',
        table_name: 'Patients',
        partition_id: 'part-04',
        status: 'completed',
        attempts: 1,
        max_attempts: 3,
        spec: {},
        rows_rejected: 11,
        rejection_reasons: { 'Invalid UTF-8': 11 },
        dead_letter_artifacts: [
          {
            uri: 's3://clinical-dlq-prod/unbak/run-dlq-test/dbo.Patients/part-04.parquet',
            row_count: 11,
            byte_size: 1843,
            key_id: 'dlq-kek',
            key_version: 3,
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe('RunRejectedRecordsPanel', () => {
  it('renders destination bar, encryption badge, threshold status, and per-partition artifacts', async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    render(<RunRejectedRecordsPanel run={buildRun()} />);

    expect(screen.getByText('Dead-letter destination')).toBeInTheDocument();
    expect(
      screen.getByRole('table', { name: 'Rejected records by partition' }),
    ).toBeInTheDocument();
    expect(screen.getByText('s3://clinical-dlq-prod/unbak/')).toBeInTheDocument();
    expect(screen.getByText('Encrypted: dlq-kek v3')).toBeInTheDocument();
    expect(screen.getByText(/Max partition: 31 \/ 500 limit \(42 total\)/i)).toBeInTheDocument();

    expect(screen.getByText('dbo.Encounters')).toBeInTheDocument();
    expect(screen.getByText('part-02')).toBeInTheDocument();
    expect(screen.getByText('Decimal overflow')).toBeInTheDocument();
    expect(screen.getByText('31')).toBeInTheDocument();
    expect(screen.getByText(/part-02\.parquet/)).toBeInTheDocument();

    expect(screen.getByText('dbo.Patients')).toBeInTheDocument();
    expect(screen.getByText('part-04')).toBeInTheDocument();
    expect(screen.getByText('Invalid UTF-8')).toBeInTheDocument();
    expect(screen.getByText('11')).toBeInTheDocument();
    expect(screen.getByText(/part-04\.parquet/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /copy s3 uri/i }));
    expect(writeText).toHaveBeenCalledWith('s3://clinical-dlq-prod/unbak/');

    const copyButtons = screen.getAllByRole('button', { name: /^copy uri for /i });
    expect(copyButtons).toHaveLength(2);
    expect(copyButtons[0]).toHaveAccessibleName(
      'Copy URI for dbo.Encounters part-02 (part-02.parquet)',
    );
    expect(copyButtons[0]).toHaveClass('min-h-6', 'min-w-6');
    await user.click(copyButtons[0]!);
    expect(writeText).toHaveBeenCalledWith(
      's3://clinical-dlq-prod/unbak/run-dlq-test/dbo.Encounters/part-02.parquet',
    );
  });

  it('uses scheme-aware destination copy labels and omits fabricated limits', () => {
    render(
      <RunRejectedRecordsPanel
        run={buildRun({
          dead_letter_policy: {
            mode: 'quarantine_continue',
            max_rejected_rows_per_partition: null,
            uri_prefix: 'gs://clinical-dlq-prod/unbak',
            encryption_key_id: 'dlq-kek',
            encryption_key_version: 3,
          },
        })}
      />,
    );

    expect(screen.getByText(/Total rejected: 42/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /copy gcs uri/i })).toBeInTheDocument();
  });

  it('renders plain-language empty state with no fail_partition enum and exposes recovery action when permitted', async () => {
    const user = userEvent.setup();
    const onConfigure = vi.fn();
    render(
      <RunRejectedRecordsPanel
        run={buildRun({
          rows_rejected: 0,
          rejection_reasons: {},
          dead_letter_policy: {
            mode: 'fail_partition',
            max_rejected_rows_per_partition: 500,
            uri_prefix: null,
            encryption_key_id: null,
            encryption_key_version: null,
          },
          partitions: [],
        })}
        onConfigureDeadLetterPolicy={onConfigure}
      />,
    );

    expect(screen.getByText('No rejected records')).toBeInTheDocument();
    expect(
      screen.getByText(
        /Dead-letter quarantine is off for this run\. Rows that fail validation stop the partition instead of being quarantined\./i,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/fail_partition/i)).not.toBeInTheDocument();

    const configureButton = screen.getByRole('button', { name: /configure dead-letter policy/i });
    await user.click(configureButton);
    expect(onConfigure).toHaveBeenCalledTimes(1);
  });

  it('hides Configure dead-letter policy button when callback is omitted (read-only user)', () => {
    render(
      <RunRejectedRecordsPanel
        run={buildRun({
          rows_rejected: 0,
          rejection_reasons: {},
          dead_letter_policy: null,
          partitions: [],
        })}
      />,
    );

    expect(screen.getByText('No rejected records')).toBeInTheDocument();
    expect(screen.queryByText(/fail_partition/i)).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /configure dead-letter policy/i }),
    ).not.toBeInTheDocument();
  });

  it('displays Copy failed and announces failure without announcing Copied when clipboard writes fail', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockRejectedValue(new Error('Clipboard blocked'));
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const execCommand = vi.fn().mockReturnValue(false);
    Object.defineProperty(document, 'execCommand', {
      value: execCommand,
      configurable: true,
    });

    render(
      <LiveAnnouncerProvider>
        <RunRejectedRecordsPanel run={buildRun()} />
      </LiveAnnouncerProvider>,
    );

    const destButton = screen.getByRole('button', { name: /copy s3 uri/i });
    await user.click(destButton);

    await waitFor(() => {
      expect(destButton).toHaveTextContent('Copy failed');
    });
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(screen.getByRole('alert')).toHaveTextContent(
      /unable to copy dead-letter destination uri/i,
    );
    expect(screen.getByTestId('live-announcer')).not.toHaveTextContent(/copied/i);

    const rowButton = screen.getByRole('button', {
      name: /copy uri for dbo\.encounters part-02/i,
    });
    await user.click(rowButton);

    await waitFor(() => {
      expect(rowButton).toHaveTextContent('Copy failed');
    });
    expect(screen.getByRole('alert')).toHaveTextContent(/unable to copy artifact uri/i);
    expect(screen.getByTestId('live-announcer')).not.toHaveTextContent(/copied/i);
  });

  it('falls back to artifact.row_count for single-artifact partitions with rows_rejected === 0', () => {
    render(
      <RunRejectedRecordsPanel
        run={buildRun({
          rows_rejected: 15,
          dead_letter_policy: {
            mode: 'quarantine_continue',
            max_rejected_rows_per_partition: 10,
            uri_prefix: 's3://clinical-dlq-prod/unbak',
            encryption_key_id: null,
            encryption_key_version: null,
          },
          partitions: [
            {
              id: 'rp-single',
              run_id: 'run-dlq-test',
              table_schema: 'dbo',
              table_name: 'Orders',
              partition_id: 'part-01',
              status: 'completed',
              attempts: 1,
              max_attempts: 3,
              spec: {},
              rows_rejected: 0,
              rejection_reasons: { 'transform:invalid_date': 15 },
              dead_letter_artifacts: [
                {
                  uri: 's3://clinical-dlq-prod/unbak/run-dlq-test/dbo.Orders/part-01.parquet',
                  row_count: 15,
                  byte_size: 2048,
                },
              ],
            },
          ],
        })}
      />,
    );

    expect(screen.getByText('15')).toBeInTheDocument();
    expect(screen.getByText(/Max partition: 15 \/ 10 limit/i)).toBeInTheDocument();
    expect(screen.getByText('Threshold exceeded')).toBeInTheDocument();
  });

  it('renders summary banner and fallback notice without an empty table when rows_rejected > 0 and partitions is empty', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <RunRejectedRecordsPanel
        run={buildRun({
          rows_rejected: 12,
          rejection_reasons: { 'transform:invalid_date': 12 },
          partitions: [],
        })}
      />,
    );

    expect(screen.getByTestId('run-rejected-records-banner')).toBeInTheDocument();
    expect(screen.getByTestId('run-rejected-records-fallback')).toHaveTextContent(
      /12 rejected records were recorded at the run level/i,
    );
    const reasonTrigger = screen.getByRole('button', { name: 'Transform: Invalid date' });
    expect(reasonTrigger).not.toHaveAttribute('title');
    reasonTrigger.focus();
    await user.keyboard('{Enter}');
    const popover = screen.getByRole('dialog', {
      name: /raw rejection reason codes for transform: invalid date/i,
    });
    expect(popover).toHaveTextContent('transform:invalid_date');
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', {
        name: /raw rejection reason codes for transform: invalid date/i,
      }),
    ).toBeNull();
    expect(container.querySelector('table')).toBeNull();
    expect(container.querySelector('tbody')).toBeNull();
  });

  it('renders Threshold exceeded badge and cohesive rose styling across banner elements when threshold is exceeded', () => {
    const { rerender } = render(
      <RunRejectedRecordsPanel
        run={buildRun({
          dead_letter_policy: {
            mode: 'quarantine_continue',
            max_rejected_rows_per_partition: 20,
            uri_prefix: 's3://clinical-dlq-prod/unbak',
            encryption_key_id: 'dlq-kek',
            encryption_key_version: 3,
          },
        })}
      />,
    );

    const banner = screen.getByTestId('run-rejected-records-banner');
    expect(banner).toHaveClass('border-rose-300', 'bg-rose-50', 'text-rose-900');
    expect(screen.getByText('Threshold exceeded')).toBeInTheDocument();
    expect(screen.getByText('s3://clinical-dlq-prod/unbak/')).toHaveClass('border-rose-300');
    expect(screen.getByText('Encrypted: dlq-kek v3')).toHaveClass(
      'border-rose-300',
      'bg-rose-100',
      'text-rose-900',
    );
    expect(screen.getByRole('button', { name: /copy s3 uri/i })).toHaveClass(
      'border-rose-600',
      'text-rose-900',
    );

    // Also verify rose fallback text when destination prefix is not configured.
    rerender(
      <RunRejectedRecordsPanel
        run={buildRun({
          dead_letter_policy: {
            mode: 'quarantine_continue',
            max_rejected_rows_per_partition: 20,
            uri_prefix: null,
            encryption_key_id: null,
            encryption_key_version: null,
          },
          partitions: [
            {
              id: 'rp-no-uri',
              run_id: 'run-dlq-test',
              table_schema: 'dbo',
              table_name: 'Encounters',
              partition_id: 'part-02',
              status: 'completed',
              attempts: 1,
              max_attempts: 3,
              spec: {},
              rows_rejected: 31,
              rejection_reasons: { 'transform:invalid_date': 31 },
              dead_letter_artifacts: [],
            },
          ],
        })}
      />,
    );

    expect(screen.getByText('Threshold exceeded')).toBeInTheDocument();
    expect(screen.getByText('Not configured')).toHaveClass('text-rose-800');
  });

  it('formats backend rejection reason slugs into readable labels with raw slug tooltips', () => {
    render(
      <RunRejectedRecordsPanel
        run={buildRun({
          partitions: [
            {
              id: 'rp-slug',
              run_id: 'run-dlq-test',
              table_schema: 'dbo',
              table_name: 'Encounters',
              partition_id: 'part-02',
              status: 'completed',
              attempts: 1,
              max_attempts: 3,
              spec: {},
              rows_rejected: 36,
              rejection_reasons: {
                'transform:invalid_date': 31,
                'other:additional_reasons': 5,
              },
              dead_letter_artifacts: [],
            },
          ],
        })}
      />,
    );

    const reasonLabel = screen.getByText(
      'Transform: Invalid date (31) · Other: Additional reasons (5)',
    );
    const reasonCell = reasonLabel.closest('td');
    expect(reasonCell).not.toBeNull();
    expect(reasonCell).not.toHaveAttribute('title');
    expect(reasonCell).toHaveTextContent(
      'transform:invalid_date (31) · other:additional_reasons (5)',
    );
  });
});
