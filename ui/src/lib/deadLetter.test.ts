import { describe, expect, it } from 'vitest';
import type { Run } from '../api/types';
import {
  artifactFilename,
  copyDestinationLabel,
  deriveDeadLetterSummary,
  formatRejectionReason,
  formatRejectionReasonSummary,
  resolveDestinationPrefix,
  resolveEncryptionBadge,
} from './deadLetter';

function buildRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-dlq-unit',
    pipeline_id: 'pipe-1',
    policy_version_id: 'pv-1',
    status: 'committed',
    started_at: '2026-06-01T10:00:00Z',
    finished_at: '2026-06-01T10:04:00Z',
    triggered_by: 'user-1',
    bytes_written: 1024,
    data_committed: true,
    destination_targets: [],
    key_versions: {},
    partitions_completed: 1,
    partitions_total: 1,
    post_job_results: [],
    read_mode: 'streaming',
    rows_in: 100,
    rows_out: 90,
    rows_rejected: 10,
    rejection_reasons: {},
    dead_letter_policy: {
      mode: 'quarantine_continue',
      max_rejected_rows_per_partition: 50,
      uri_prefix: 's3://dlq-bucket/prefix',
      encryption_key_id: null,
      encryption_key_version: null,
    },
    partitions: [],
    ...overrides,
  };
}

describe('formatRejectionReason', () => {
  it('formats <stage>:<code_slug> backend identifiers into readable labels', () => {
    expect(formatRejectionReason('transform:invalid_date')).toBe('Transform: Invalid date');
    expect(formatRejectionReason('other:additional_reasons')).toBe('Other: Additional reasons');
    expect(formatRejectionReason('data:malformed_record')).toBe('Data: Malformed record');
    expect(formatRejectionReason('validation:decimal-overflow')).toBe(
      'Validation: Decimal overflow',
    );
    expect(formatRejectionReason('decode:invalid_utf8')).toBe('Decode: Invalid UTF-8');
    expect(formatRejectionReason('row_rule:missing_json_id')).toBe('Row rule: Missing JSON ID');
  });

  it('ignores Object.prototype keys when checking acronyms', () => {
    expect(formatRejectionReason('transform:constructor')).toBe('Transform: Constructor');
    expect(formatRejectionReason('transform:toString')).toBe('Transform: Tostring');
    expect(formatRejectionReason('constructor:valueOf')).toBe('Constructor: Valueof');
  });

  it('preserves non-colon human-readable strings as-is', () => {
    expect(formatRejectionReason('Decimal overflow')).toBe('Decimal overflow');
    expect(formatRejectionReason('Invalid UTF-8')).toBe('Invalid UTF-8');
  });

  it('preserves malformed colon strings, already-formatted labels, and empty strings safely', () => {
    expect(formatRejectionReason('Transform: invalid date format')).toBe(
      'Transform: invalid date format',
    );
    expect(formatRejectionReason('transform:')).toBe('transform:');
    expect(formatRejectionReason(':invalid_date')).toBe(':invalid_date');
    expect(formatRejectionReason(':')).toBe(':');
    expect(formatRejectionReason('   ')).toBe('');
    expect(formatRejectionReason('transform:a:b')).toBe('transform:a:b');
  });
});

describe('formatRejectionReasonSummary', () => {
  it('falls back to Data validation error when reasons are empty or absent', () => {
    expect(formatRejectionReasonSummary(undefined)).toEqual({
      label: 'Data validation error',
      rawTitle: undefined,
    });
    expect(formatRejectionReasonSummary({})).toEqual({
      label: 'Data validation error',
      rawTitle: undefined,
    });
  });

  it('formats a single backend slug and preserves the raw slug for tooltip', () => {
    expect(formatRejectionReasonSummary({ 'transform:invalid_date': 12 })).toEqual({
      label: 'Transform: Invalid date',
      rawTitle: 'transform:invalid_date',
    });
  });

  it('omits rawTitle when the single reason is already human-readable', () => {
    expect(formatRejectionReasonSummary({ 'Decimal overflow': 31 })).toEqual({
      label: 'Decimal overflow',
      rawTitle: undefined,
    });
    expect(formatRejectionReasonSummary({ ' Decimal overflow ': 31 })).toEqual({
      label: 'Decimal overflow',
      rawTitle: undefined,
    });
  });

  it('formats multiple reasons with counts and joins raw slugs for tooltip', () => {
    expect(
      formatRejectionReasonSummary({
        'transform:invalid_date': 1200,
        'other:additional_reasons': 5,
      }),
    ).toEqual({
      label: 'Transform: Invalid date (1,200) · Other: Additional reasons (5)',
      rawTitle: 'transform:invalid_date (1,200) · other:additional_reasons (5)',
    });
  });
});

describe('deriveDeadLetterSummary', () => {
  it('falls back to artifact.row_count for single-artifact partitions with rows_rejected === 0', () => {
    const summary = deriveDeadLetterSummary(
      buildRun({
        rows_rejected: 0,
        partitions: [
          {
            id: 'rp-1',
            run_id: 'run-dlq-unit',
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
                uri: 's3://dlq-bucket/prefix/part-01.parquet',
                row_count: 15,
                byte_size: 2048,
              },
            ],
          },
        ],
      }),
    );

    expect(summary.rows).toHaveLength(1);
    expect(summary.rows[0]?.rowsRejected).toBe(15);
    expect(summary.rows[0]?.reasonCategory).toBe('Transform: Invalid date');
    expect(summary.rows[0]?.reasonRawTitle).toBe('transform:invalid_date');
    expect(summary.maxPartitionRejected).toBe(15);
    expect(summary.totalRejected).toBe(15);
  });

  it('sums multi-artifact row counts for maxPartitionRejected when part.rows_rejected is 0', () => {
    const summary = deriveDeadLetterSummary(
      buildRun({
        rows_rejected: 15,
        partitions: [
          {
            id: 'rp-1',
            run_id: 'run-dlq-unit',
            table_schema: 'dbo',
            table_name: 'Orders',
            partition_id: 'part-01',
            status: 'completed',
            attempts: 1,
            max_attempts: 3,
            spec: {},
            rows_rejected: 0,
            rejection_reasons: {},
            dead_letter_artifacts: [
              {
                uri: 's3://dlq-bucket/prefix/part-01-a.parquet',
                row_count: 10,
                byte_size: 1024,
              },
              {
                uri: 's3://dlq-bucket/prefix/part-01-b.parquet',
                row_count: 5,
                byte_size: 512,
              },
            ],
          },
        ],
      }),
    );

    expect(summary.rows.map((r) => r.rowsRejected)).toEqual([10, 5]);
    expect(summary.maxPartitionRejected).toBe(15);
    expect(summary.totalRejected).toBe(15);
  });

  it('preserves run-level totalRejected when partitions is empty', () => {
    const summary = deriveDeadLetterSummary(
      buildRun({
        rows_rejected: 12,
        partitions: [],
      }),
    );

    expect(summary.rows).toEqual([]);
    expect(summary.totalRejected).toBe(12);
    expect(summary.maxPartitionRejected).toBe(0);
  });
});

describe('URI and metadata helpers', () => {
  it('extracts filenames and resolves prefixes, labels, and encryption badges', () => {
    expect(artifactFilename('s3://bucket/path/part-02.parquet')).toBe('part-02.parquet');
    expect(artifactFilename('s3://bucket/path/part-02.parquet/')).toBe('part-02.parquet');
    expect(copyDestinationLabel('s3://bucket/')).toBe('Copy S3 URI');
    expect(copyDestinationLabel('gs://bucket/')).toBe('Copy GCS URI');
    expect(copyDestinationLabel('abfss://container@acct/path')).toBe('Copy Azure URI');
    expect(copyDestinationLabel('https://example.com/dlq')).toBe('Copy URI');

    const run = buildRun({
      dead_letter_policy: {
        mode: 'quarantine_continue',
        max_rejected_rows_per_partition: 50,
        uri_prefix: 's3://dlq-bucket/prefix',
        encryption_key_id: 'dlq-kek',
        encryption_key_version: 2,
      },
    });
    expect(resolveDestinationPrefix(run, [])).toBe('s3://dlq-bucket/prefix/');
    expect(resolveEncryptionBadge(run, [])).toBe('Encrypted: dlq-kek v2');
  });
});
