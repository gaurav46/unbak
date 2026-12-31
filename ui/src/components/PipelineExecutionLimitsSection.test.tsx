import { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { OnlineWorkerMemorySummary } from '../lib/workerMemory';
import {
  PipelineExecutionLimitsSection,
  createExecutionLimitsDraft,
  validateExecutionLimitsDraft,
  type ExecutionLimitsDraft,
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

  it('parses valid stall_timeout_secs and formats single and combined timeout previews', () => {
    const allThree = createExecutionLimitsDraft({
      max_concurrent_partitions: 4,
      memory_limit_bytes: 512 * 1024 * 1024,
      run_timeout_secs: 3600,
      partition_timeout_secs: 600,
      stall_timeout_secs: 300,
    });
    expect(allThree.stallTimeoutSecsInput).toBe('300');

    const resAll = validateExecutionLimitsDraft(allThree, 512 * 1024 * 1024, 3600);
    expect(resAll.error).toBeNull();
    expect(resAll.stallTimeoutInvalid).toBe(false);
    expect(resAll.parsedStallTimeoutSecs).toBe(300);
    expect(resAll.preview).toBe(
      'Up to 4 workers · 512 MiB memory · 60m run / 10m partition / 5m stall',
    );

    const stallOnly = {
      ...createExecutionLimitsDraft(null),
      stallTimeoutSecsInput: '120',
    };
    const resOnly = validateExecutionLimitsDraft(stallOnly, null);
    expect(resOnly.error).toBeNull();
    expect(resOnly.parsedStallTimeoutSecs).toBe(120);
    expect(resOnly.preview).toBe('Unlimited workers · 2m stall timeout');
  });

  it('accepts valid stall_timeout_secs boundary equalities (30, 86400, stall === partition, stall === run)', () => {
    const base = createExecutionLimitsDraft(null);

    const minBound = validateExecutionLimitsDraft({ ...base, stallTimeoutSecsInput: '30' }, null);
    expect(minBound.error).toBeNull();
    expect(minBound.stallTimeoutInvalid).toBe(false);
    expect(minBound.parsedStallTimeoutSecs).toBe(30);

    const maxBound = validateExecutionLimitsDraft(
      { ...base, stallTimeoutSecsInput: '86400' },
      null,
    );
    expect(maxBound.error).toBeNull();
    expect(maxBound.stallTimeoutInvalid).toBe(false);
    expect(maxBound.parsedStallTimeoutSecs).toBe(86400);

    const equalPartition = validateExecutionLimitsDraft(
      {
        ...base,
        runTimeoutMinsInput: '10',
        partitionTimeoutSecsInput: '300',
        stallTimeoutSecsInput: '300',
      },
      null,
    );
    expect(equalPartition.error).toBeNull();
    expect(equalPartition.stallTimeoutInvalid).toBe(false);
    expect(equalPartition.parsedStallTimeoutSecs).toBe(300);

    const equalRun = validateExecutionLimitsDraft(
      {
        ...base,
        runTimeoutMinsInput: '5',
        partitionTimeoutSecsInput: '',
        stallTimeoutSecsInput: '300',
      },
      null,
    );
    expect(equalRun.error).toBeNull();
    expect(equalRun.stallTimeoutInvalid).toBe(false);
    expect(equalRun.parsedStallTimeoutSecs).toBe(300);

    const equalUntouchedRun = validateExecutionLimitsDraft(
      createExecutionLimitsDraft({
        max_concurrent_partitions: null,
        memory_limit_bytes: null,
        run_timeout_secs: 90,
        partition_timeout_secs: null,
        stall_timeout_secs: 90,
      }),
      null,
      90,
    );
    expect(equalUntouchedRun.error).toBeNull();
    expect(equalUntouchedRun.stallTimeoutInvalid).toBe(false);
    expect(equalUntouchedRun.parsedStallTimeoutSecs).toBe(90);
  });

  it('rejects out-of-range and non-integer stall_timeout_secs values', () => {
    const base = createExecutionLimitsDraft(null);
    for (const invalid of ['0', '29', '86401', 'abc', '-30', '45.5']) {
      const result = validateExecutionLimitsDraft(
        { ...base, stallTimeoutSecsInput: invalid },
        null,
      );
      expect(result.stallTimeoutInvalid).toBe(true);
      expect(result.parsedStallTimeoutSecs).toBeNull();
      expect(result.stallTimeoutError).toBe(
        'Stall timeout must be between 30 and 86400 seconds (24 hours).',
      );
      expect(result.error).toBe('Stall timeout must be between 30 and 86400 seconds (24 hours).');
    }
  });

  it('rejects stall timeout exceeding partition timeout or run timeout and clears cleanly', () => {
    const base = createExecutionLimitsDraft({
      max_concurrent_partitions: 4,
      memory_limit_bytes: null,
      run_timeout_secs: 600,
      partition_timeout_secs: 600,
      stall_timeout_secs: 300,
    });

    const loweredPartition = validateExecutionLimitsDraft(
      { ...base, partitionTimeoutSecsInput: '180' },
      null,
      600,
    );
    expect(loweredPartition.stallTimeoutInvalid).toBe(true);
    expect(loweredPartition.parsedStallTimeoutSecs).toBeNull();
    expect(loweredPartition.stallTimeoutError).toBe(
      'Stall timeout must not exceed partition timeout.',
    );
    expect(loweredPartition.error).toBe('Stall timeout must not exceed partition timeout.');

    const loweredRun = validateExecutionLimitsDraft(
      { ...base, partitionTimeoutSecsInput: '', runTimeoutMinsInput: '2' },
      null,
      600,
    );
    expect(loweredRun.stallTimeoutInvalid).toBe(true);
    expect(loweredRun.parsedStallTimeoutSecs).toBeNull();
    expect(loweredRun.stallTimeoutError).toBe('Stall timeout must not exceed run timeout.');

    const untouchedRunConflict = validateExecutionLimitsDraft(
      {
        ...createExecutionLimitsDraft({
          max_concurrent_partitions: null,
          memory_limit_bytes: null,
          run_timeout_secs: 80,
          partition_timeout_secs: null,
          stall_timeout_secs: 85,
        }),
      },
      null,
      80,
    );
    expect(untouchedRunConflict.stallTimeoutInvalid).toBe(true);
    expect(untouchedRunConflict.stallTimeoutError).toBe(
      'Stall timeout must not exceed run timeout.',
    );

    const cleared = validateExecutionLimitsDraft(
      { ...base, partitionTimeoutSecsInput: '180', stallTimeoutSecsInput: '' },
      null,
      600,
    );
    expect(cleared.error).toBeNull();
    expect(cleared.stallTimeoutInvalid).toBe(false);
    expect(cleared.parsedStallTimeoutSecs).toBeNull();
    expect(cleared.parsedPartitionTimeoutSecs).toBe(180);
  });
});

function createWorkerMemory(
  overrides: Partial<OnlineWorkerMemorySummary> = {},
): OnlineWorkerMemorySummary {
  return {
    telemetryStatus: 'ready',
    onlineWorkerCount: 2,
    reportingWorkerCount: 2,
    lowestCeilingBytes: 64 * 1024 * 1024,
    lowestCeilingMib: 64,
    defaultMinMib: 64,
    defaultMaxMib: 64,
    telemetryLabel: 'Fleet default: 64 MiB · Active ceiling: 64 MiB (2 online workers)',
    ...overrides,
  };
}

function ExecutionLimitsHarness({
  idPrefix = 'test-limits',
  workerMemory = createWorkerMemory(),
  initialDraft = createExecutionLimitsDraft(null),
}: {
  idPrefix?: string;
  workerMemory?: OnlineWorkerMemorySummary;
  initialDraft?: ExecutionLimitsDraft;
}) {
  const [draft, setDraft] = useState<ExecutionLimitsDraft>(initialDraft);
  const validation = validateExecutionLimitsDraft(draft, null);
  return (
    <PipelineExecutionLimitsSection
      idPrefix={idPrefix}
      draft={draft}
      validation={validation}
      workerMemory={workerMemory}
      onChange={(patch) => setDraft((prev) => ({ ...prev, ...patch }))}
    />
  );
}

describe('PipelineExecutionLimitsSection accessibility', () => {
  it('exposes role="group" named "Execution Limits" around all four numeric inputs', () => {
    render(<ExecutionLimitsHarness />);

    const group = screen.getByRole('group', { name: 'Execution Limits' });
    expect(group).toHaveAttribute('aria-labelledby', 'test-limits-execution-limits-heading');
    expect(document.getElementById('test-limits-execution-limits-heading')).toHaveTextContent(
      'Execution Limits',
    );
    expect(within(group).getByLabelText(/max concurrent partitions/i)).toBeInTheDocument();
    expect(within(group).getByLabelText(/memory budget \(mib\)/i)).toBeInTheDocument();
    expect(within(group).getByLabelText(/run timeout \(min\)/i)).toBeInTheDocument();
    expect(within(group).getByLabelText(/partition timeout \(sec\)/i)).toBeInTheDocument();
    const stallInput = within(group).getByLabelText(/stall timeout \(sec\)/i);
    expect(stallInput).toBeInTheDocument();
    expect(stallInput).toHaveAttribute('min', '30');
    expect(stallInput).toHaveAttribute('max', '86400');
    expect(stallInput).toHaveAttribute('placeholder', 'Unlimited');
    expect(stallInput).toHaveAttribute('aria-describedby', 'test-limits-stall-timeout-secs-hint');
    expect(document.getElementById('test-limits-stall-timeout-secs-hint')).toHaveTextContent(
      '30 to 86,400 sec. Must not exceed partition or run timeout.',
    );
  });

  it('immediately flags Stall timeout (sec) with polite inline error when lowering Partition timeout below it', async () => {
    const user = userEvent.setup();
    render(
      <ExecutionLimitsHarness
        initialDraft={createExecutionLimitsDraft({
          max_concurrent_partitions: 4,
          memory_limit_bytes: null,
          run_timeout_secs: 3600,
          partition_timeout_secs: 600,
          stall_timeout_secs: 300,
        })}
      />,
    );

    const partitionInput = screen.getByLabelText(/partition timeout \(sec\)/i);
    const stallInput = screen.getByLabelText(/stall timeout \(sec\)/i);
    expect(stallInput).toHaveValue(300);
    expect(stallInput).not.toHaveAttribute('aria-invalid', 'true');

    await user.clear(partitionInput);
    await user.type(partitionInput, '180');

    expect(stallInput).toHaveAttribute('aria-invalid', 'true');
    expect(stallInput).toHaveAttribute(
      'aria-describedby',
      'test-limits-stall-timeout-secs-hint test-limits-stall-timeout-secs-error',
    );
    const stallErrorEl = document.getElementById('test-limits-stall-timeout-secs-error');
    expect(stallErrorEl).toHaveAttribute('aria-live', 'polite');
    expect(stallErrorEl).toHaveTextContent('Stall timeout must not exceed partition timeout.');

    await user.clear(stallInput);
    expect(stallInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(stallInput).toHaveAttribute('aria-describedby', 'test-limits-stall-timeout-secs-hint');
  });

  it('keeps an empty role="status" node mounted before clamp, updates the same node on clamp, and clears on reset', async () => {
    const user = userEvent.setup();
    render(<ExecutionLimitsHarness />);

    const memoryInput = screen.getByLabelText(/memory budget \(mib\)/i);
    const statusNode = screen.getByTestId('test-limits-memory-clamp-status');

    expect(statusNode).toHaveAttribute('role', 'status');
    expect(statusNode).toHaveAttribute('aria-live', 'polite');
    expect(statusNode).toHaveAttribute('aria-atomic', 'true');
    expect(statusNode).toHaveAttribute('id', 'test-limits-memory-clamp-warning');
    expect(statusNode).toBeEmptyDOMElement();
    expect(screen.queryByTestId('test-limits-memory-clamp-warning')).not.toBeInTheDocument();
    expect(memoryInput).toHaveAttribute('aria-describedby', 'test-limits-memory-budget-hint');

    await user.type(memoryInput, '256');

    expect(screen.getByTestId('test-limits-memory-clamp-status')).toBe(statusNode);
    expect(statusNode).toHaveTextContent(
      'Exceeds active worker ceiling (64 MiB). Workers will clamp runs to 64 MiB until restarted with --max-memory-limit-bytes.',
    );
    expect(screen.getByTestId('test-limits-memory-clamp-warning')).toHaveTextContent(
      'Exceeds active worker ceiling (64 MiB). Workers will clamp runs to 64 MiB until restarted with --max-memory-limit-bytes.',
    );
    expect(memoryInput).toHaveAttribute(
      'aria-describedby',
      'test-limits-memory-budget-hint test-limits-memory-clamp-warning',
    );

    await user.clear(memoryInput);

    expect(screen.getByTestId('test-limits-memory-clamp-status')).toBe(statusNode);
    expect(statusNode).toBeEmptyDOMElement();
    expect(screen.queryByTestId('test-limits-memory-clamp-warning')).not.toBeInTheDocument();
    expect(memoryInput).toHaveAttribute('aria-describedby', 'test-limits-memory-budget-hint');
  });

  it('keeps the clamp status region empty when memory budget is invalid or telemetry is not ready', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<ExecutionLimitsHarness />);

    const memoryInput = screen.getByLabelText(/memory budget \(mib\)/i);
    const statusNode = screen.getByTestId('test-limits-memory-clamp-status');

    await user.type(memoryInput, '4096');
    expect(screen.getByTestId('test-limits-memory-clamp-status')).toBe(statusNode);
    expect(statusNode).toBeEmptyDOMElement();
    expect(screen.queryByTestId('test-limits-memory-clamp-warning')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(memoryInput).toHaveAttribute('aria-invalid', 'true');
    expect(memoryInput).toHaveAttribute(
      'aria-describedby',
      'test-limits-memory-budget-hint test-limits-memory-budget-mib-error',
    );
    const memoryErrorEl = document.getElementById('test-limits-memory-budget-mib-error');
    expect(memoryErrorEl).toHaveAttribute('aria-live', 'polite');
    expect(memoryErrorEl).toHaveTextContent(
      'Memory budget must be an integer between 1 and 4095 MiB.',
    );

    await user.clear(memoryInput);
    await user.type(memoryInput, '256');
    expect(statusNode).toHaveTextContent('Exceeds active worker ceiling (64 MiB).');

    rerender(
      <ExecutionLimitsHarness
        workerMemory={createWorkerMemory({
          lowestCeilingBytes: 128 * 1024 * 1024,
          lowestCeilingMib: 128,
          telemetryLabel: 'Fleet default: 64 MiB · Active ceiling: 128 MiB (2 online workers)',
        })}
      />,
    );
    expect(screen.getByTestId('test-limits-memory-clamp-status')).toBe(statusNode);
    expect(statusNode).toHaveTextContent('Exceeds active worker ceiling (128 MiB).');

    rerender(
      <ExecutionLimitsHarness
        workerMemory={createWorkerMemory({
          telemetryStatus: 'error',
          lowestCeilingBytes: null,
          lowestCeilingMib: null,
          telemetryLabel: 'Unable to load worker memory limits. Clamp checks are unavailable.',
        })}
      />,
    );
    expect(screen.getByTestId('test-limits-memory-clamp-status')).toBe(statusNode);
    expect(statusNode).toBeEmptyDOMElement();
    expect(screen.queryByTestId('test-limits-memory-clamp-warning')).not.toBeInTheDocument();
    expect(memoryInput).toHaveAttribute('aria-describedby', 'test-limits-memory-budget-hint');
  });

  it('links each invalid input to its own polite inline error when multiple limits fail simultaneously', async () => {
    const user = userEvent.setup();
    render(<ExecutionLimitsHarness />);

    const maxConcurrentInput = screen.getByLabelText(/max concurrent partitions/i);
    const runTimeoutInput = screen.getByLabelText(/run timeout \(min\)/i);
    const partitionTimeoutInput = screen.getByLabelText(/partition timeout \(sec\)/i);

    await user.type(maxConcurrentInput, '0');
    await user.type(runTimeoutInput, '0');
    await user.type(partitionTimeoutInput, '10');

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    expect(maxConcurrentInput).toHaveAttribute('aria-invalid', 'true');
    expect(maxConcurrentInput).toHaveAttribute(
      'aria-describedby',
      'test-limits-max-concurrent-error',
    );
    expect(document.getElementById('test-limits-max-concurrent-error')).toHaveAttribute(
      'aria-live',
      'polite',
    );
    expect(document.getElementById('test-limits-max-concurrent-error')).toHaveTextContent(
      'Max concurrent partitions must be an integer between 1 and 1000.',
    );

    expect(runTimeoutInput).toHaveAttribute('aria-invalid', 'true');
    expect(runTimeoutInput).toHaveAttribute(
      'aria-describedby',
      'test-limits-run-timeout-mins-error',
    );
    expect(document.getElementById('test-limits-run-timeout-mins-error')).toHaveAttribute(
      'aria-live',
      'polite',
    );
    expect(document.getElementById('test-limits-run-timeout-mins-error')).toHaveTextContent(
      'Run timeout must be between 1 and 10080 minutes (7 days).',
    );

    expect(partitionTimeoutInput).toHaveAttribute('aria-invalid', 'true');
    expect(partitionTimeoutInput).toHaveAttribute(
      'aria-describedby',
      'test-limits-partition-timeout-secs-error',
    );
    expect(document.getElementById('test-limits-partition-timeout-secs-error')).toHaveAttribute(
      'aria-live',
      'polite',
    );
    expect(document.getElementById('test-limits-partition-timeout-secs-error')).toHaveTextContent(
      'Partition timeout must be between 30 and 86400 seconds (24 hours).',
    );
  });

  it('keeps a single persistent role="status" node across telemetry loading, error, and ready states with Retry outside role="status"', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    function TelemetryHarness({ workerMemory }: { workerMemory: OnlineWorkerMemorySummary }) {
      const draft = createExecutionLimitsDraft(null);
      const validation = validateExecutionLimitsDraft(draft, null);
      return (
        <PipelineExecutionLimitsSection
          idPrefix="telemetry-limits"
          draft={draft}
          validation={validation}
          workerMemory={workerMemory}
          onRetryWorkerMemory={onRetry}
          onChange={() => {}}
        />
      );
    }

    const { rerender } = render(
      <TelemetryHarness
        workerMemory={createWorkerMemory({
          telemetryStatus: 'ready',
          telemetryLabel: 'Fleet default: 64 MiB · Active ceiling: 64 MiB (2 online workers)',
        })}
      />,
    );

    const clampStatus = screen.getByTestId('telemetry-limits-memory-clamp-status');
    const telemetryStatus = screen.getAllByRole('status').find((node) => node !== clampStatus);
    expect(telemetryStatus).toBeDefined();
    expect(telemetryStatus).toBeEmptyDOMElement();

    rerender(
      <TelemetryHarness
        workerMemory={createWorkerMemory({
          telemetryStatus: 'loading',
          lowestCeilingBytes: null,
          lowestCeilingMib: null,
          telemetryLabel: 'Loading worker memory limits…',
        })}
      />,
    );

    expect(screen.getByTestId('telemetry-limits-memory-ceiling-telemetry')).toBe(telemetryStatus);
    expect(telemetryStatus).toHaveTextContent('Loading worker memory limits…');

    rerender(
      <TelemetryHarness
        workerMemory={createWorkerMemory({
          telemetryStatus: 'error',
          lowestCeilingBytes: null,
          lowestCeilingMib: null,
          telemetryLabel: 'Unable to load worker memory limits. Clamp checks are unavailable.',
        })}
      />,
    );

    expect(screen.getAllByRole('status').find((node) => node !== clampStatus)).toBe(
      telemetryStatus,
    );
    expect(telemetryStatus).toHaveTextContent(
      'Unable to load worker memory limits. Clamp checks are unavailable.',
    );
    expect(
      within(telemetryStatus!).queryByRole('button', { name: /retry/i }),
    ).not.toBeInTheDocument();

    const retryButton = screen.getByRole('button', { name: /retry/i });
    await user.click(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <TelemetryHarness
        workerMemory={createWorkerMemory({
          telemetryStatus: 'ready',
          telemetryLabel: 'Fleet default: 64 MiB · Active ceiling: 64 MiB (2 online workers)',
        })}
      />,
    );

    expect(screen.getAllByRole('status').find((node) => node !== clampStatus)).toBe(
      telemetryStatus,
    );
    expect(telemetryStatus).toBeEmptyDOMElement();
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
  });
});
