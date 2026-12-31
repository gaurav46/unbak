import { RefreshCw, TriangleExclamationPoint } from 'lucide-react';
import type { Pipeline } from '../api/types';
import {
  BYTES_PER_MIB,
  MAX_MEMORY_BUDGET_MIB,
  bytesToPipelineMemoryMib,
  getMemoryBudgetClampState,
  type OnlineWorkerMemorySummary,
} from '../lib/workerMemory';
import { FormField, OutlinedButton, TextInput, mergeDescribedBy } from './FormControls';
import { LiveStatusRegion } from './LiveStatusRegion';

export interface ExecutionLimitsDraft {
  maxConcurrentInput: string;
  memoryBudgetMibInput: string;
  runTimeoutMinsInput: string;
  partitionTimeoutSecsInput: string;
  stallTimeoutSecsInput: string;
}

export interface ExecutionLimitsValidation {
  parsedMaxConcurrent: number | null;
  parsedMemoryBudgetMib: number | null;
  parsedMemoryLimitBytes: number | null;
  parsedRunTimeoutSecs: number | null;
  parsedPartitionTimeoutSecs: number | null;
  parsedStallTimeoutSecs: number | null;
  maxConcurrentInvalid: boolean;
  memoryBudgetInvalid: boolean;
  runTimeoutInvalid: boolean;
  partitionTimeoutInvalid: boolean;
  stallTimeoutInvalid: boolean;
  maxConcurrentError: string | null;
  memoryBudgetError: string | null;
  runTimeoutError: string | null;
  partitionTimeoutError: string | null;
  stallTimeoutError: string | null;
  error: string | null;
  preview: string;
}

function formatExecutionTimeoutCompact(secs: number): string {
  if (secs < 60 || secs % 60 !== 0) {
    return `${secs}s`;
  }
  if (secs <= 7200) {
    return `${secs / 60}m`;
  }
  if (secs % 3600 === 0) {
    return `${secs / 3600}h`;
  }
  return `${secs / 60}m`;
}

function runTimeoutSecsToMinsInput(runTimeoutSecs: number | null | undefined): string {
  return runTimeoutSecs != null ? String(Math.max(1, Math.round(runTimeoutSecs / 60))) : '';
}

export function createExecutionLimitsDraft(
  pipeline: Pick<
    Pipeline,
    | 'max_concurrent_partitions'
    | 'memory_limit_bytes'
    | 'run_timeout_secs'
    | 'partition_timeout_secs'
    | 'stall_timeout_secs'
  > | null,
): ExecutionLimitsDraft {
  if (!pipeline) {
    return {
      maxConcurrentInput: '',
      memoryBudgetMibInput: '',
      runTimeoutMinsInput: '',
      partitionTimeoutSecsInput: '',
      stallTimeoutSecsInput: '',
    };
  }
  return {
    maxConcurrentInput:
      pipeline.max_concurrent_partitions != null ? String(pipeline.max_concurrent_partitions) : '',
    memoryBudgetMibInput:
      pipeline.memory_limit_bytes != null
        ? String(bytesToPipelineMemoryMib(pipeline.memory_limit_bytes))
        : '',
    runTimeoutMinsInput: runTimeoutSecsToMinsInput(pipeline.run_timeout_secs),
    partitionTimeoutSecsInput:
      pipeline.partition_timeout_secs != null ? String(pipeline.partition_timeout_secs) : '',
    stallTimeoutSecsInput:
      pipeline.stall_timeout_secs != null ? String(pipeline.stall_timeout_secs) : '',
  };
}

export function formatExecutionLimitsPreview(
  maxConcurrent: number | null,
  memoryBudgetMib: number | null,
  runTimeoutSecs: number | null,
  partitionTimeoutSecs: number | null,
  stallTimeoutSecs: number | null = null,
): string {
  const workerPart =
    maxConcurrent !== null
      ? maxConcurrent === 1
        ? 'Up to 1 worker'
        : `Up to ${maxConcurrent} workers`
      : 'Unlimited workers';
  const memoryPart = memoryBudgetMib !== null ? `${memoryBudgetMib} MiB memory` : null;
  const timeoutSegments: string[] = [];
  if (runTimeoutSecs !== null) {
    timeoutSegments.push(`${formatExecutionTimeoutCompact(runTimeoutSecs)} run`);
  }
  if (partitionTimeoutSecs !== null) {
    timeoutSegments.push(`${formatExecutionTimeoutCompact(partitionTimeoutSecs)} partition`);
  }
  if (stallTimeoutSecs !== null) {
    timeoutSegments.push(`${formatExecutionTimeoutCompact(stallTimeoutSecs)} stall`);
  }
  const timeoutPart =
    timeoutSegments.length === 0
      ? 'no timeout'
      : timeoutSegments.length === 1
        ? `${timeoutSegments[0]} timeout`
        : timeoutSegments.join(' / ');
  return [workerPart, memoryPart, timeoutPart]
    .filter((part): part is string => part !== null)
    .join(' · ');
}

export function validateExecutionLimitsDraft(
  draft: ExecutionLimitsDraft,
  initialMemoryLimitBytes: number | null,
  initialRunTimeoutSecs: number | null = null,
): ExecutionLimitsValidation {
  const initialMemoryBudgetMibInput =
    initialMemoryLimitBytes != null
      ? String(bytesToPipelineMemoryMib(initialMemoryLimitBytes))
      : '';
  const initialRunTimeoutMinsInput = runTimeoutSecsToMinsInput(initialRunTimeoutSecs);

  const trimmedMaxConcurrent = draft.maxConcurrentInput.trim();
  const parsedMaxConcurrent =
    trimmedMaxConcurrent === ''
      ? null
      : /^\d+$/.test(trimmedMaxConcurrent)
        ? Number.parseInt(trimmedMaxConcurrent, 10)
        : Number.NaN;

  const trimmedMemoryBudgetMib = draft.memoryBudgetMibInput.trim();
  const parsedMemoryBudgetMib =
    trimmedMemoryBudgetMib === ''
      ? null
      : /^\d+$/.test(trimmedMemoryBudgetMib)
        ? Number.parseInt(trimmedMemoryBudgetMib, 10)
        : Number.NaN;

  const parsedMemoryLimitBytes =
    trimmedMemoryBudgetMib === initialMemoryBudgetMibInput
      ? initialMemoryLimitBytes
      : parsedMemoryBudgetMib === null
        ? null
        : Number.isInteger(parsedMemoryBudgetMib)
          ? parsedMemoryBudgetMib * BYTES_PER_MIB
          : Number.NaN;

  const trimmedRunTimeoutMins = draft.runTimeoutMinsInput.trim();
  const parsedRunTimeoutMins =
    trimmedRunTimeoutMins === ''
      ? null
      : /^\d+$/.test(trimmedRunTimeoutMins)
        ? Number.parseInt(trimmedRunTimeoutMins, 10)
        : Number.NaN;
  const parsedRunTimeoutSecs =
    trimmedRunTimeoutMins === initialRunTimeoutMinsInput
      ? initialRunTimeoutSecs
      : parsedRunTimeoutMins === null
        ? null
        : Number.isInteger(parsedRunTimeoutMins)
          ? parsedRunTimeoutMins * 60
          : Number.NaN;

  const trimmedPartitionTimeoutSecs = draft.partitionTimeoutSecsInput.trim();
  const parsedPartitionTimeoutSecs =
    trimmedPartitionTimeoutSecs === ''
      ? null
      : /^\d+$/.test(trimmedPartitionTimeoutSecs)
        ? Number.parseInt(trimmedPartitionTimeoutSecs, 10)
        : Number.NaN;

  const trimmedStallTimeoutSecs = draft.stallTimeoutSecsInput.trim();
  const parsedStallTimeoutSecs =
    trimmedStallTimeoutSecs === ''
      ? null
      : /^\d+$/.test(trimmedStallTimeoutSecs)
        ? Number.parseInt(trimmedStallTimeoutSecs, 10)
        : Number.NaN;

  const maxConcurrentInvalid =
    parsedMaxConcurrent !== null &&
    (!Number.isInteger(parsedMaxConcurrent) ||
      parsedMaxConcurrent < 1 ||
      parsedMaxConcurrent > 1000);
  const memoryBudgetInvalid =
    parsedMemoryBudgetMib !== null &&
    (!Number.isInteger(parsedMemoryBudgetMib) ||
      parsedMemoryBudgetMib < 1 ||
      parsedMemoryBudgetMib > MAX_MEMORY_BUDGET_MIB);
  const runTimeoutInvalid =
    parsedRunTimeoutMins !== null &&
    (!Number.isInteger(parsedRunTimeoutMins) ||
      parsedRunTimeoutMins < 1 ||
      parsedRunTimeoutMins > 10080);
  const partitionTimeoutRangeInvalid =
    parsedPartitionTimeoutSecs !== null &&
    (!Number.isInteger(parsedPartitionTimeoutSecs) ||
      parsedPartitionTimeoutSecs < 30 ||
      parsedPartitionTimeoutSecs > 86400);
  const partitionExceedsRunTimeout =
    !runTimeoutInvalid &&
    !partitionTimeoutRangeInvalid &&
    parsedRunTimeoutSecs !== null &&
    parsedPartitionTimeoutSecs !== null &&
    parsedPartitionTimeoutSecs > parsedRunTimeoutSecs;
  const partitionTimeoutInvalid = partitionTimeoutRangeInvalid || partitionExceedsRunTimeout;

  const stallTimeoutRangeInvalid =
    parsedStallTimeoutSecs !== null &&
    (!Number.isInteger(parsedStallTimeoutSecs) ||
      parsedStallTimeoutSecs < 30 ||
      parsedStallTimeoutSecs > 86400);
  const stallExceedsPartitionTimeout =
    !partitionTimeoutRangeInvalid &&
    !stallTimeoutRangeInvalid &&
    parsedPartitionTimeoutSecs !== null &&
    parsedStallTimeoutSecs !== null &&
    parsedStallTimeoutSecs > parsedPartitionTimeoutSecs;
  const stallExceedsRunTimeout =
    !runTimeoutInvalid &&
    !stallTimeoutRangeInvalid &&
    parsedRunTimeoutSecs !== null &&
    parsedStallTimeoutSecs !== null &&
    parsedStallTimeoutSecs > parsedRunTimeoutSecs;
  const stallTimeoutInvalid =
    stallTimeoutRangeInvalid || stallExceedsPartitionTimeout || stallExceedsRunTimeout;

  const maxConcurrentError = maxConcurrentInvalid
    ? 'Max concurrent partitions must be an integer between 1 and 1000.'
    : null;
  const memoryBudgetError = memoryBudgetInvalid
    ? `Memory budget must be an integer between 1 and ${MAX_MEMORY_BUDGET_MIB} MiB.`
    : null;
  const runTimeoutError = runTimeoutInvalid
    ? 'Run timeout must be between 1 and 10080 minutes (7 days).'
    : null;
  const partitionTimeoutError = partitionTimeoutRangeInvalid
    ? 'Partition timeout must be between 30 and 86400 seconds (24 hours).'
    : partitionExceedsRunTimeout
      ? 'Partition timeout must not exceed run timeout.'
      : null;
  const stallTimeoutError = stallTimeoutRangeInvalid
    ? 'Stall timeout must be between 30 and 86400 seconds (24 hours).'
    : stallExceedsPartitionTimeout
      ? 'Stall timeout must not exceed partition timeout.'
      : stallExceedsRunTimeout
        ? 'Stall timeout must not exceed run timeout.'
        : null;

  const error =
    maxConcurrentError ??
    memoryBudgetError ??
    runTimeoutError ??
    partitionTimeoutError ??
    stallTimeoutError;

  const preview = formatExecutionLimitsPreview(
    maxConcurrentInvalid ? null : parsedMaxConcurrent,
    memoryBudgetInvalid ? null : parsedMemoryBudgetMib,
    runTimeoutInvalid ? null : parsedRunTimeoutSecs,
    partitionTimeoutRangeInvalid ? null : parsedPartitionTimeoutSecs,
    stallTimeoutRangeInvalid ? null : parsedStallTimeoutSecs,
  );

  return {
    parsedMaxConcurrent: maxConcurrentInvalid ? null : parsedMaxConcurrent,
    parsedMemoryBudgetMib: memoryBudgetInvalid ? null : parsedMemoryBudgetMib,
    parsedMemoryLimitBytes: memoryBudgetInvalid ? null : parsedMemoryLimitBytes,
    parsedRunTimeoutSecs: runTimeoutInvalid ? null : parsedRunTimeoutSecs,
    parsedPartitionTimeoutSecs: partitionTimeoutInvalid ? null : parsedPartitionTimeoutSecs,
    parsedStallTimeoutSecs: stallTimeoutInvalid ? null : parsedStallTimeoutSecs,
    maxConcurrentInvalid,
    memoryBudgetInvalid,
    runTimeoutInvalid,
    partitionTimeoutInvalid,
    stallTimeoutInvalid,
    maxConcurrentError,
    memoryBudgetError,
    runTimeoutError,
    partitionTimeoutError,
    stallTimeoutError,
    error,
    preview,
  };
}

export interface PipelineExecutionLimitsSectionProps {
  idPrefix: string;
  testId?: string;
  previewTestId?: string;
  draft: ExecutionLimitsDraft;
  validation: ExecutionLimitsValidation;
  workerMemory: OnlineWorkerMemorySummary;
  onRetryWorkerMemory?: () => void;
  isRetryingWorkerMemory?: boolean;
  disabled?: boolean;
  onChange: (patch: Partial<ExecutionLimitsDraft>) => void;
}

export function PipelineExecutionLimitsSection({
  idPrefix,
  testId,
  previewTestId,
  draft,
  validation,
  workerMemory,
  onRetryWorkerMemory,
  isRetryingWorkerMemory = false,
  disabled = false,
  onChange,
}: PipelineExecutionLimitsSectionProps) {
  const sectionHeadingId = `${idPrefix}-execution-limits-heading`;
  const maxConcurrentId = `${idPrefix}-max-concurrent`;
  const memoryBudgetMibId = `${idPrefix}-memory-budget-mib`;
  const memoryBudgetHintId = `${idPrefix}-memory-budget-hint`;
  const memoryClampWarnId = `${idPrefix}-memory-clamp-warning`;
  const runTimeoutMinsId = `${idPrefix}-run-timeout-mins`;
  const partitionTimeoutSecsId = `${idPrefix}-partition-timeout-secs`;
  const stallTimeoutSecsId = `${idPrefix}-stall-timeout-secs`;

  const clampState = validation.memoryBudgetInvalid
    ? { clamped: false, ceilingMib: workerMemory.lowestCeilingMib }
    : getMemoryBudgetClampState(validation.parsedMemoryLimitBytes, workerMemory);

  const showClampWarning =
    workerMemory.telemetryStatus === 'ready' &&
    clampState.clamped &&
    clampState.ceilingMib !== null;
  const clampWarningMessage = showClampWarning
    ? `Exceeds active worker ceiling (${clampState.ceilingMib} MiB). Workers will clamp runs to ${clampState.ceilingMib} MiB until restarted with --max-memory-limit-bytes.`
    : null;
  const memoryExtraDescribedBy = mergeDescribedBy(
    memoryBudgetHintId,
    showClampWarning && memoryClampWarnId,
  );

  return (
    <div
      role="group"
      aria-labelledby={sectionHeadingId}
      data-testid={testId ?? `${idPrefix}-execution-limits`}
      className="rounded-lg border border-slate-200 bg-white p-3.5 space-y-2.5 flex flex-col justify-between"
    >
      <div className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span
            id={sectionHeadingId}
            className="text-[11px] font-bold uppercase tracking-wide text-slate-700"
          >
            Execution Limits
          </span>
          <span className="text-[11px] text-emerald-700 font-medium">
            Worker cap, memory &amp; timeouts
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <FormField
            id={maxConcurrentId}
            label="Max concurrent partitions"
            labelClassName="mb-1 text-slate-600 font-medium"
            error={validation.maxConcurrentError}
            errorLive="polite"
            errorCompact
          >
            {(fieldProps) => (
              <TextInput
                {...fieldProps}
                type="number"
                min={1}
                max={1000}
                placeholder="Unlimited"
                disabled={disabled}
                value={draft.maxConcurrentInput}
                onChange={(e) => onChange({ maxConcurrentInput: e.target.value })}
                className="w-full rounded-md px-2.5 py-1.5 text-xs tabular-nums"
              />
            )}
          </FormField>

          <FormField
            id={memoryBudgetMibId}
            label="Memory budget (MiB)"
            labelClassName="mb-1 text-slate-600 font-medium"
            error={validation.memoryBudgetError}
            errorLive="polite"
            errorCompact
            extraDescribedBy={memoryExtraDescribedBy}
          >
            {(fieldProps) => (
              <TextInput
                {...fieldProps}
                type="number"
                min={1}
                max={MAX_MEMORY_BUDGET_MIB}
                placeholder="Worker default"
                disabled={disabled}
                value={draft.memoryBudgetMibInput}
                onChange={(e) => onChange({ memoryBudgetMibInput: e.target.value })}
                className={`w-full rounded-md px-2.5 py-1.5 text-xs tabular-nums ${
                  showClampWarning
                    ? 'border-2! border-amber-400! focus:border-amber-500! focus:ring-amber-500!'
                    : ''
                }`}
              />
            )}
          </FormField>

          <div className="sm:col-span-2 space-y-1.5">
            <LiveStatusRegion
              id={
                workerMemory.telemetryStatus === 'error' ||
                workerMemory.telemetryStatus === 'loading'
                  ? memoryBudgetHintId
                  : undefined
              }
              message={
                workerMemory.telemetryStatus === 'error' ||
                workerMemory.telemetryStatus === 'loading'
                  ? workerMemory.telemetryLabel
                  : null
              }
              tone={workerMemory.telemetryStatus === 'error' ? 'warning' : 'neutral'}
              variant={workerMemory.telemetryStatus === 'error' ? 'banner' : 'inline'}
              icon={
                workerMemory.telemetryStatus === 'error' ? (
                  <TriangleExclamationPoint
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600"
                    aria-hidden="true"
                  />
                ) : null
              }
              bannerTestId={
                workerMemory.telemetryStatus === 'error'
                  ? `${idPrefix}-memory-ceiling-telemetry`
                  : undefined
              }
              testId={
                workerMemory.telemetryStatus === 'loading'
                  ? `${idPrefix}-memory-ceiling-telemetry`
                  : undefined
              }
              className={
                workerMemory.telemetryStatus === 'error'
                  ? 'rounded-md border-amber-300 px-2.5 py-2 text-[11px] font-normal text-amber-900 leading-snug'
                  : 'text-[11px] text-slate-500'
              }
              actionSlot={
                workerMemory.telemetryStatus === 'error' && onRetryWorkerMemory ? (
                  <OutlinedButton
                    tone="warning"
                    size="sm"
                    data-testid={`${idPrefix}-memory-telemetry-retry`}
                    aria-disabled={isRetryingWorkerMemory || undefined}
                    aria-busy={isRetryingWorkerMemory || undefined}
                    onClick={() => {
                      if (isRetryingWorkerMemory) return;
                      onRetryWorkerMemory();
                    }}
                    className="shrink-0"
                  >
                    <RefreshCw
                      className={`h-3 w-3 ${isRetryingWorkerMemory ? 'animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                    <span>{isRetryingWorkerMemory ? 'Retrying…' : 'Retry'}</span>
                  </OutlinedButton>
                ) : undefined
              }
            />
            {workerMemory.telemetryStatus !== 'error' &&
              workerMemory.telemetryStatus !== 'loading' && (
                <p
                  id={memoryBudgetHintId}
                  data-testid={`${idPrefix}-memory-ceiling-telemetry`}
                  className="text-[11px] text-slate-500"
                >
                  {workerMemory.telemetryLabel}
                </p>
              )}
            <LiveStatusRegion
              id={memoryClampWarnId}
              message={clampWarningMessage}
              tone="warning"
              variant="compact"
              bannerTestId={`${idPrefix}-memory-clamp-warning`}
              testId={`${idPrefix}-memory-clamp-status`}
              className="w-full text-[11px] font-normal leading-snug"
            />
          </div>

          <div className="sm:col-span-2 grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <FormField
              id={runTimeoutMinsId}
              label="Run timeout (min)"
              labelClassName="mb-1 text-slate-600 font-medium"
              error={validation.runTimeoutError}
              errorLive="polite"
              errorCompact
            >
              {(fieldProps) => (
                <TextInput
                  {...fieldProps}
                  type="number"
                  min={1}
                  max={10080}
                  placeholder="Unlimited"
                  disabled={disabled}
                  value={draft.runTimeoutMinsInput}
                  onChange={(e) => onChange({ runTimeoutMinsInput: e.target.value })}
                  className="w-full rounded-md px-2.5 py-1.5 text-xs tabular-nums"
                />
              )}
            </FormField>

            <FormField
              id={partitionTimeoutSecsId}
              label="Partition timeout (sec)"
              labelClassName="mb-1 text-slate-600 font-medium"
              error={validation.partitionTimeoutError}
              errorLive="polite"
              errorCompact
            >
              {(fieldProps) => (
                <TextInput
                  {...fieldProps}
                  type="number"
                  min={30}
                  max={86400}
                  placeholder="Unlimited"
                  disabled={disabled}
                  value={draft.partitionTimeoutSecsInput}
                  onChange={(e) => onChange({ partitionTimeoutSecsInput: e.target.value })}
                  className="w-full rounded-md px-2.5 py-1.5 text-xs tabular-nums"
                />
              )}
            </FormField>

            <FormField
              id={stallTimeoutSecsId}
              label="Stall timeout (sec)"
              labelClassName="mb-1 text-slate-600 font-medium"
              hint="30 to 86,400 sec. Must not exceed partition or run timeout."
              hintClassName="text-[11px] text-slate-500 leading-snug"
              error={validation.stallTimeoutError}
              errorLive="polite"
              errorCompact
            >
              {(fieldProps) => (
                <TextInput
                  {...fieldProps}
                  type="number"
                  min={30}
                  max={86400}
                  placeholder="Unlimited"
                  disabled={disabled}
                  value={draft.stallTimeoutSecsInput}
                  onChange={(e) => onChange({ stallTimeoutSecsInput: e.target.value })}
                  className="w-full rounded-md px-2.5 py-1.5 text-xs tabular-nums"
                />
              )}
            </FormField>
          </div>
        </div>
      </div>

      <p
        data-testid={previewTestId ?? `${idPrefix}-execution-limits-preview`}
        className="text-[11px] font-mono text-emerald-800 bg-emerald-50/70 rounded px-2 py-1 border border-emerald-100"
      >
        {validation.preview}
      </p>
    </div>
  );
}
