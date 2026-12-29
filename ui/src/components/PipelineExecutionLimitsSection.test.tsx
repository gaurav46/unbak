import { describe, expect, it } from 'vitest';
import {
  createExecutionLimitsDraft,
  validateExecutionLimitsDraft,
} from './PipelineExecutionLimitsSection';

describe('validateExecutionLimitsDraft', () => {
  it('preserves an untouched non-minute initial run_timeout_secs', () => {
    const draft = createExecutionLimitsDraft({
      max_concurrent_partitions: null,
      memory_limit_bytes: null,
      run_timeout_secs: 90,
      partition_timeout_secs: null,
    });

    expect(draft.runTimeoutMinsInput).toBe('2');

    const result = validateExecutionLimitsDraft(draft, null, 90);
    expect(result.error).toBeNull();
    expect(result.runTimeoutInvalid).toBe(false);
    expect(result.parsedRunTimeoutSecs).toBe(90);
    expect(result.preview).toBe('Unlimited workers · 90s run timeout');
  });

  it('keeps an untouched 80s run timeout valid with a 75s partition timeout', () => {
    const draft = createExecutionLimitsDraft({
      max_concurrent_partitions: null,
      memory_limit_bytes: null,
      run_timeout_secs: 80,
      partition_timeout_secs: 75,
    });

    expect(draft.runTimeoutMinsInput).toBe('1');

    const result = validateExecutionLimitsDraft(draft, null, 80);
    expect(result.error).toBeNull();
    expect(result.runTimeoutInvalid).toBe(false);
    expect(result.partitionTimeoutInvalid).toBe(false);
    expect(result.parsedRunTimeoutSecs).toBe(80);
    expect(result.parsedPartitionTimeoutSecs).toBe(75);
    expect(result.preview).toBe('Unlimited workers · 80s run / 75s partition');
  });

  it('still rejects a partition timeout exceeding the preserved run timeout', () => {
    const draft = createExecutionLimitsDraft({
      max_concurrent_partitions: null,
      memory_limit_bytes: null,
      run_timeout_secs: 80,
      partition_timeout_secs: 85,
    });

    const result = validateExecutionLimitsDraft(draft, null, 80);
    expect(result.partitionTimeoutInvalid).toBe(true);
    expect(result.error).toBe('Partition timeout must not exceed run timeout.');
    expect(result.parsedRunTimeoutSecs).toBe(80);
    expect(result.parsedPartitionTimeoutSecs).toBeNull();
  });

  it('submits null when clearing the run timeout input on an existing pipeline', () => {
    const draft = {
      ...createExecutionLimitsDraft({
        max_concurrent_partitions: null,
        memory_limit_bytes: null,
        run_timeout_secs: 90,
        partition_timeout_secs: null,
      }),
      runTimeoutMinsInput: '',
    };

    const result = validateExecutionLimitsDraft(draft, null, 90);
    expect(result.error).toBeNull();
    expect(result.runTimeoutInvalid).toBe(false);
    expect(result.parsedRunTimeoutSecs).toBeNull();
    expect(result.preview).toBe('Unlimited workers · no timeout');
  });

  it('submits minutes * 60 when the user edits the run timeout input', () => {
    const draft = {
      ...createExecutionLimitsDraft({
        max_concurrent_partitions: null,
        memory_limit_bytes: null,
        run_timeout_secs: 80,
        partition_timeout_secs: 75,
      }),
      runTimeoutMinsInput: '2',
    };

    const result = validateExecutionLimitsDraft(draft, null, 80);
    expect(result.error).toBeNull();
    expect(result.runTimeoutInvalid).toBe(false);
    expect(result.parsedRunTimeoutSecs).toBe(120);
    expect(result.preview).toBe('Unlimited workers · 2m run / 75s partition');
  });

  it('flags runTimeoutInvalid for out-of-range or non-integer user edits', () => {
    const baseDraft = createExecutionLimitsDraft({
      max_concurrent_partitions: null,
      memory_limit_bytes: null,
      run_timeout_secs: 80,
      partition_timeout_secs: null,
    });

    for (const invalidInput of ['0', '10081', 'abc', '-5']) {
      const result = validateExecutionLimitsDraft(
        { ...baseDraft, runTimeoutMinsInput: invalidInput },
        null,
        80,
      );
      expect(result.runTimeoutInvalid).toBe(true);
      expect(result.parsedRunTimeoutSecs).toBeNull();
      expect(result.error).toBe('Run timeout must be between 1 and 10080 minutes (7 days).');
    }
  });

  it('defaults initialRunTimeoutSecs to null for create-pipeline drafts', () => {
    const draft = {
      ...createExecutionLimitsDraft(null),
      runTimeoutMinsInput: '3',
    };

    const result = validateExecutionLimitsDraft(draft, null);
    expect(result.error).toBeNull();
    expect(result.parsedRunTimeoutSecs).toBe(180);
  });
});
