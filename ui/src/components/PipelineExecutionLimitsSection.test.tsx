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
