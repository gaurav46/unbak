import { useCallback, useEffect, useMemo, useRef, useState, type SubmitEvent } from 'react';
import { flushSync } from 'react-dom';
import { errorMessage } from '../../api/client';
import type { OnlineWorkerMemorySummary } from '../../lib/workerMemory';
import { useUpdatePipelineSchedule } from '../../api/hooks';
import type { Pipeline } from '../../api/types';
import {
  ActionButton,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  TextInput,
  focusFieldById,
} from '../../components/FormControls';
import { useLiveAnnounce } from '../../context/LiveAnnouncerContext';
import type { RegisterDirtyGuard } from '../../lib/dirtyGuard';
import { formatBackoffDuration, summarizePipelineSchedules } from './shared';
import {
  areScheduleInputsEqual,
  ClearSchedulesConfirmation,
  createExecutionLimitsDraft,
  evaluateScheduleRows,
  MultiScheduleListEditor,
  PipelineExecutionLimitsSection,
  useScheduleRowDrafts,
  validateExecutionLimitsDraft,
  type ExecutionLimitsDraft,
  type ScheduleRowDraft,
} from './pipelineFormShared';

function formatBackoffSchedulePreview(
  maxAttempts: number,
  initialDelaySecs: number,
  maxDelaySecs: number,
  multiplier: number,
): string | null {
  if (
    !Number.isInteger(maxAttempts) ||
    maxAttempts < 1 ||
    maxAttempts > 20 ||
    !Number.isInteger(initialDelaySecs) ||
    initialDelaySecs < 1 ||
    initialDelaySecs > 3600 ||
    !Number.isInteger(maxDelaySecs) ||
    maxDelaySecs < initialDelaySecs ||
    maxDelaySecs > 86400 ||
    !Number.isFinite(multiplier) ||
    multiplier < 1 ||
    multiplier > 10
  ) {
    return null;
  }
  if (maxAttempts === 1) {
    return 'No automatic retries (single attempt).';
  }
  const retryCount = maxAttempts - 1;
  const shown = Math.min(retryCount, 5);
  const delays: string[] = [];
  for (let i = 0; i < shown; i += 1) {
    const raw = initialDelaySecs * multiplier ** i;
    const capped = Math.min(maxDelaySecs, raw);
    delays.push(formatBackoffDuration(capped));
  }
  const suffix = retryCount > shown ? ', …' : '';
  return `Exponential backoff with jitter: ${delays.join(', ')}${suffix}`;
}

export function InlineScheduleEditor({
  pipeline,
  workerMemory,
  onRetryWorkerMemory,
  isRetryingWorkerMemory,
  onRegisterDirtyGuard,
  onClose,
}: {
  pipeline: Pipeline;
  workerMemory: OnlineWorkerMemorySummary;
  onRetryWorkerMemory: () => void;
  isRetryingWorkerMemory: boolean;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onClose: () => void;
}) {
  const updateSchedule = useUpdatePipelineSchedule();
  const announce = useLiveAnnounce();
  const [error, setError] = useState<string | null>(null);
  const [confirmClearSchedules, setConfirmClearSchedules] = useState(false);
  const [initialBaseline] = useState(() => ({
    warnCountInput: String(pipeline.failure_warning_count ?? 20),
    warnDaysInput: String(
      Math.max(1, Math.round((pipeline.failure_warning_window_hours ?? 96) / 24)),
    ),
    autoPauseEnabled:
      pipeline.failure_auto_disable_count !== null &&
      pipeline.failure_auto_disable_count !== undefined,
    pauseCountInput: String(pipeline.failure_auto_disable_count ?? 30),
    pauseDaysInput: String(
      Math.max(1, Math.round((pipeline.failure_auto_disable_window_hours ?? 168) / 24)),
    ),
    retryMaxAttemptsInput: String(pipeline.retry_max_attempts ?? 5),
    retryInitialDelayInput: String(pipeline.retry_initial_delay_secs ?? 10),
    retryMultiplierInput: String(pipeline.retry_backoff_multiplier ?? 2),
    retryMaxDelayInput: String(pipeline.retry_max_delay_secs ?? 300),
    executionLimits: createExecutionLimitsDraft(pipeline),
  }));
  const initialScheduleCount = useMemo(
    () => summarizePipelineSchedules(pipeline).totalCount,
    [pipeline],
  );
  const {
    scheduleRows: rows,
    setScheduleRows,
    expandedScheduleKey: expandedKey,
    setExpandedScheduleKey: setExpandedKey,
    initialSerializedSchedules,
    currentSerializedSchedules: serializedSchedules,
    rowEvaluations,
    firstInvalidRow,
    scheduleCountError,
    scheduleListError,
    hasInvalidCron,
    activeConfigurationCount,
    hasScheduleDraftChanges,
    handleAddScheduleRow,
    handleRemoveScheduleRow,
  } = useScheduleRowDrafts({
    pipeline,
    onAdd: () => setConfirmClearSchedules(false),
    onRemove: (nextRows) => {
      if (evaluateScheduleRows(nextRows).activeConfigurationCount > 0) {
        setConfirmClearSchedules(false);
      }
    },
    onMutate: () => setError(null),
  });
  const requiresClearConfirmation = initialScheduleCount > 0 && activeConfigurationCount === 0;
  const [warnCountInput, setWarnCountInput] = useState(initialBaseline.warnCountInput);
  const [warnDaysInput, setWarnDaysInput] = useState(initialBaseline.warnDaysInput);
  const [autoPauseEnabled, setAutoPauseEnabled] = useState(initialBaseline.autoPauseEnabled);
  const [pauseCountInput, setPauseCountInput] = useState(initialBaseline.pauseCountInput);
  const [pauseDaysInput, setPauseDaysInput] = useState(initialBaseline.pauseDaysInput);
  const [retryMaxAttemptsInput, setRetryMaxAttemptsInput] = useState(
    initialBaseline.retryMaxAttemptsInput,
  );
  const [retryInitialDelayInput, setRetryInitialDelayInput] = useState(
    initialBaseline.retryInitialDelayInput,
  );
  const [retryMultiplierInput, setRetryMultiplierInput] = useState(
    initialBaseline.retryMultiplierInput,
  );
  const [retryMaxDelayInput, setRetryMaxDelayInput] = useState(initialBaseline.retryMaxDelayInput);
  const [executionLimits, setExecutionLimits] = useState<ExecutionLimitsDraft>(
    () => initialBaseline.executionLimits,
  );

  const parsedWarnCount = Number.parseInt(warnCountInput, 10);
  const parsedWarnDays = Number.parseInt(warnDaysInput, 10);
  const parsedPauseCount = Number.parseInt(pauseCountInput, 10);
  const parsedPauseDays = Number.parseInt(pauseDaysInput, 10);
  const parsedRetryMaxAttempts = Number.parseInt(retryMaxAttemptsInput, 10);
  const parsedRetryInitialDelay = Number.parseInt(retryInitialDelayInput, 10);
  const parsedRetryMaxDelay = Number.parseInt(retryMaxDelayInput, 10);
  const parsedRetryMultiplier = Number.parseFloat(retryMultiplierInput);

  const executionLimitsIdPrefix = `inline-schedule-${pipeline.id}`;
  const executionLimitsValidation = useMemo(
    () =>
      validateExecutionLimitsDraft(
        executionLimits,
        pipeline.memory_limit_bytes ?? null,
        pipeline.run_timeout_secs ?? null,
      ),
    [executionLimits, pipeline.memory_limit_bytes, pipeline.run_timeout_secs],
  );

  const formErrorSummaryId = `inline-schedule-error-summary-${pipeline.id}`;
  const warnCountId = `inline-schedule-warn-count-${pipeline.id}`;
  const warnDaysId = `inline-schedule-warn-days-${pipeline.id}`;
  const pauseCountId = `inline-schedule-pause-count-${pipeline.id}`;
  const pauseDaysId = `inline-schedule-pause-days-${pipeline.id}`;
  const retryMaxAttemptsId = `inline-schedule-retry-max-attempts-${pipeline.id}`;
  const retryInitialDelayId = `inline-schedule-retry-initial-delay-${pipeline.id}`;
  const retryMultiplierId = `inline-schedule-retry-multiplier-${pipeline.id}`;
  const retryMaxDelayId = `inline-schedule-retry-max-delay-${pipeline.id}`;
  const maxConcurrentId = `${executionLimitsIdPrefix}-max-concurrent`;
  const memoryBudgetMibId = `${executionLimitsIdPrefix}-memory-budget-mib`;
  const runTimeoutMinsId = `${executionLimitsIdPrefix}-run-timeout-mins`;
  const partitionTimeoutSecsId = `${executionLimitsIdPrefix}-partition-timeout-secs`;
  const stallTimeoutSecsId = `${executionLimitsIdPrefix}-stall-timeout-secs`;

  const warnCountInvalidBase = !Number.isInteger(parsedWarnCount) || parsedWarnCount < 1;
  const warnDaysInvalid = !Number.isInteger(parsedWarnDays) || parsedWarnDays < 1;
  const pauseCountInvalidBase =
    autoPauseEnabled && (!Number.isInteger(parsedPauseCount) || parsedPauseCount < 1);
  const pauseDaysInvalid =
    autoPauseEnabled && (!Number.isInteger(parsedPauseDays) || parsedPauseDays < 1);
  const warnPauseOrderInvalid =
    autoPauseEnabled &&
    !warnCountInvalidBase &&
    !pauseCountInvalidBase &&
    parsedWarnCount >= parsedPauseCount;

  const warnCountError = warnCountInvalidBase
    ? 'Warning failure count must be at least 1.'
    : warnPauseOrderInvalid
      ? 'Warning failure count must be strictly less than auto-pause failure count.'
      : null;
  const warnDaysError = warnDaysInvalid ? 'Warning window must be at least 1 day.' : null;
  const pauseCountError = pauseCountInvalidBase
    ? 'Auto-pause failure count must be at least 1.'
    : null;
  const pauseDaysError = pauseDaysInvalid ? 'Auto-pause window must be at least 1 day.' : null;

  let guardrailError: string | null = null;
  if (warnCountInvalidBase) {
    guardrailError = 'Warning failure count must be at least 1.';
  } else if (warnDaysInvalid) {
    guardrailError = 'Warning window must be at least 1 day.';
  } else if (pauseCountInvalidBase) {
    guardrailError = 'Auto-pause failure count must be at least 1.';
  } else if (pauseDaysInvalid) {
    guardrailError = 'Auto-pause window must be at least 1 day.';
  } else if (warnPauseOrderInvalid) {
    guardrailError = 'Warning failure count must be strictly less than auto-pause failure count.';
  }

  const retryMaxAttemptsInvalid =
    !Number.isInteger(parsedRetryMaxAttempts) ||
    parsedRetryMaxAttempts < 1 ||
    parsedRetryMaxAttempts > 20;
  const retryInitialDelayInvalidBase =
    !Number.isInteger(parsedRetryInitialDelay) ||
    parsedRetryInitialDelay < 1 ||
    parsedRetryInitialDelay > 3600;
  const retryMultiplierInvalid =
    !Number.isFinite(parsedRetryMultiplier) ||
    parsedRetryMultiplier < 1 ||
    parsedRetryMultiplier > 10;
  const retryMaxDelayRangeInvalid =
    !Number.isInteger(parsedRetryMaxDelay) ||
    parsedRetryMaxDelay < 1 ||
    parsedRetryMaxDelay > 86400;
  const retryDelayOrderInvalid =
    !retryInitialDelayInvalidBase &&
    !retryMaxDelayRangeInvalid &&
    parsedRetryMaxDelay < parsedRetryInitialDelay;
  const retryMaxDelayInvalid = retryMaxDelayRangeInvalid || retryDelayOrderInvalid;

  const retryMaxAttemptsError = retryMaxAttemptsInvalid
    ? 'Max attempts must be an integer between 1 and 20.'
    : null;
  const retryInitialDelayError = retryInitialDelayInvalidBase
    ? 'Initial delay must be between 1 and 3600 seconds.'
    : null;
  const retryMultiplierError = retryMultiplierInvalid
    ? 'Backoff multiplier must be between 1.0 and 10.0.'
    : null;
  const retryMaxDelayError = retryMaxDelayInvalid
    ? 'Max backoff must be at least the initial delay and at most 86400 seconds.'
    : null;

  let retryPolicyError: string | null = null;
  if (retryMaxAttemptsInvalid) {
    retryPolicyError = 'Max attempts must be an integer between 1 and 20.';
  } else if (retryInitialDelayInvalidBase) {
    retryPolicyError = 'Initial delay must be between 1 and 3600 seconds.';
  } else if (retryMultiplierInvalid) {
    retryPolicyError = 'Backoff multiplier must be between 1.0 and 10.0.';
  } else if (retryMaxDelayInvalid) {
    retryPolicyError = 'Max backoff must be at least the initial delay and at most 86400 seconds.';
  }

  const firstInvalidNumericFieldId = warnCountInvalidBase
    ? warnCountId
    : warnDaysInvalid
      ? warnDaysId
      : pauseCountInvalidBase
        ? pauseCountId
        : pauseDaysInvalid
          ? pauseDaysId
          : warnPauseOrderInvalid
            ? warnCountId
            : retryMaxAttemptsInvalid
              ? retryMaxAttemptsId
              : retryInitialDelayInvalidBase
                ? retryInitialDelayId
                : retryMultiplierInvalid
                  ? retryMultiplierId
                  : retryMaxDelayInvalid
                    ? retryMaxDelayId
                    : executionLimitsValidation.maxConcurrentInvalid
                      ? maxConcurrentId
                      : executionLimitsValidation.memoryBudgetInvalid
                        ? memoryBudgetMibId
                        : executionLimitsValidation.runTimeoutInvalid
                          ? runTimeoutMinsId
                          : executionLimitsValidation.partitionTimeoutInvalid
                            ? partitionTimeoutSecsId
                            : executionLimitsValidation.stallTimeoutInvalid
                              ? stallTimeoutSecsId
                              : null;

  const backoffPreview = formatBackoffSchedulePreview(
    parsedRetryMaxAttempts,
    parsedRetryInitialDelay,
    parsedRetryMaxDelay,
    parsedRetryMultiplier,
  );

  const validationError =
    scheduleListError ?? guardrailError ?? retryPolicyError ?? executionLimitsValidation.error;
  const canSave =
    !hasInvalidCron &&
    validationError === null &&
    (!requiresClearConfirmation || confirmClearSchedules);

  const isDirty =
    hasScheduleDraftChanges ||
    !areScheduleInputsEqual(initialSerializedSchedules, serializedSchedules) ||
    warnCountInput !== initialBaseline.warnCountInput ||
    warnDaysInput !== initialBaseline.warnDaysInput ||
    autoPauseEnabled !== initialBaseline.autoPauseEnabled ||
    pauseCountInput !== initialBaseline.pauseCountInput ||
    pauseDaysInput !== initialBaseline.pauseDaysInput ||
    retryMaxAttemptsInput !== initialBaseline.retryMaxAttemptsInput ||
    retryInitialDelayInput !== initialBaseline.retryInitialDelayInput ||
    retryMultiplierInput !== initialBaseline.retryMultiplierInput ||
    retryMaxDelayInput !== initialBaseline.retryMaxDelayInput ||
    executionLimits.maxConcurrentInput !== initialBaseline.executionLimits.maxConcurrentInput ||
    executionLimits.memoryBudgetMibInput !== initialBaseline.executionLimits.memoryBudgetMibInput ||
    executionLimits.runTimeoutMinsInput !== initialBaseline.executionLimits.runTimeoutMinsInput ||
    executionLimits.partitionTimeoutSecsInput !==
      initialBaseline.executionLimits.partitionTimeoutSecsInput ||
    executionLimits.stallTimeoutSecsInput !== initialBaseline.executionLimits.stallTimeoutSecsInput;

  const saveDisabledReason = canSave
    ? undefined
    : (validationError ??
      (hasInvalidCron
        ? 'Fix invalid schedule cron expressions before saving.'
        : 'Confirm clearing all schedules before saving.'));

  const handleUpdateRow = (key: string, updater: (row: ScheduleRowDraft) => ScheduleRowDraft) => {
    const next = rows.map((row) => (row.key === key ? updater(row) : row));
    setScheduleRows(next);
    if (evaluateScheduleRows(next).activeConfigurationCount > 0) {
      setConfirmClearSchedules(false);
    }
    setError(null);
  };

  const persistScheduleChanges = useCallback(async () => {
    if (!canSave) {
      if (firstInvalidRow) {
        const targetFieldId =
          firstInvalidRow.row.mode === 'scheduled'
            ? `inline-schedule-preset-${pipeline.id}-${firstInvalidRow.row.key}`
            : `inline-schedule-cron-${pipeline.id}-${firstInvalidRow.row.key}`;
        if (expandedKey !== firstInvalidRow.row.key) {
          flushSync(() => {
            setExpandedKey(firstInvalidRow.row.key);
          });
        }
        focusFieldById(targetFieldId);
      } else if (firstInvalidNumericFieldId) {
        focusFieldById(firstInvalidNumericFieldId);
      }
      throw new Error(saveDisabledReason ?? 'Fix schedule validation errors before saving.');
    }
    setError(null);

    const enabledEntries = serializedSchedules.filter((s) => s.enabled);
    const primaryProjected = enabledEntries[0] ?? serializedSchedules[0] ?? null;

    try {
      await updateSchedule.mutateAsync({
        pipelineId: pipeline.id,
        body: {
          schedules: serializedSchedules,
          schedule_cron: primaryProjected ? primaryProjected.cron : null,
          schedule_timezone: primaryProjected ? (primaryProjected.timezone ?? null) : null,
          schedule_enabled: enabledEntries.length > 0,
          failure_warning_count: parsedWarnCount,
          failure_warning_window_hours: parsedWarnDays * 24,
          failure_auto_disable_count: autoPauseEnabled ? parsedPauseCount : null,
          failure_auto_disable_window_hours: parsedPauseDays * 24,
          retry_max_attempts: parsedRetryMaxAttempts,
          retry_initial_delay_secs: parsedRetryInitialDelay,
          retry_max_delay_secs: parsedRetryMaxDelay,
          retry_backoff_multiplier: parsedRetryMultiplier,
          max_concurrent_partitions: executionLimitsValidation.parsedMaxConcurrent,
          run_timeout_secs: executionLimitsValidation.parsedRunTimeoutSecs,
          partition_timeout_secs: executionLimitsValidation.parsedPartitionTimeoutSecs,
          stall_timeout_secs: executionLimitsValidation.parsedStallTimeoutSecs,
          memory_limit_bytes: executionLimitsValidation.parsedMemoryLimitBytes,
        },
      });
      const savedCount = serializedSchedules.length;
      announce(
        savedCount === 0
          ? `Saved schedule for ${pipeline.name}. Pipeline set to Manual only.`
          : `Saved ${savedCount} schedule ${savedCount === 1 ? 'configuration' : 'configurations'} for ${pipeline.name}.`,
      );
      onRegisterDirtyGuard?.(null);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      throw err;
    }
  }, [
    canSave,
    firstInvalidRow,
    pipeline.id,
    pipeline.name,
    expandedKey,
    setExpandedKey,
    firstInvalidNumericFieldId,
    saveDisabledReason,
    serializedSchedules,
    updateSchedule,
    parsedWarnCount,
    parsedWarnDays,
    autoPauseEnabled,
    parsedPauseCount,
    parsedPauseDays,
    parsedRetryMaxAttempts,
    parsedRetryInitialDelay,
    parsedRetryMaxDelay,
    parsedRetryMultiplier,
    executionLimitsValidation,
    announce,
    onRegisterDirtyGuard,
    onClose,
  ]);

  const discardScheduleChanges = useCallback(() => {
    onRegisterDirtyGuard?.(null);
    onClose();
  }, [onRegisterDirtyGuard, onClose]);

  const saveScheduleRef = useRef(persistScheduleChanges);
  const discardScheduleRef = useRef(discardScheduleChanges);
  useEffect(() => {
    saveScheduleRef.current = persistScheduleChanges;
    discardScheduleRef.current = discardScheduleChanges;
  }, [persistScheduleChanges, discardScheduleChanges]);

  useEffect(() => {
    if (!onRegisterDirtyGuard) return;
    if (!isDirty) {
      onRegisterDirtyGuard(null);
      return;
    }
    onRegisterDirtyGuard({
      title: 'Unsaved schedule changes',
      description: (
        <>
          You have unsaved schedule edits on <strong>{pipeline.name}</strong>. Save them, discard
          them, or stay on this schedule?
        </>
      ),
      saveLabel: 'Save & continue',
      canSave,
      saveDisabledReason,
      discard: () => discardScheduleRef.current(),
      save: () => saveScheduleRef.current(),
    });
    return () => onRegisterDirtyGuard(null);
  }, [isDirty, onRegisterDirtyGuard, pipeline.name, canSave, saveDisabledReason]);

  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (updateSchedule.isPending) return;
    void persistScheduleChanges().catch(() => {
      // Validation and API errors are surfaced inline via form state.
    });
  };

  return (
    <form
      onSubmit={handleSubmit}
      noValidate
      aria-label={`Edit schedule for ${pipeline.name}`}
      className="rounded-lg border border-outline bg-slate-50 p-3.5 space-y-3 text-xs"
    >
      <MultiScheduleListEditor
        idPrefix="inline-schedule"
        scopeId={pipeline.id}
        rows={rows}
        rowEvaluations={rowEvaluations}
        expandedKey={expandedKey}
        onExpandedKeyChange={setExpandedKey}
        onUpdateRow={handleUpdateRow}
        onAddRow={handleAddScheduleRow}
        onRemoveRow={handleRemoveScheduleRow}
        disabled={updateSchedule.isPending}
      />

      {requiresClearConfirmation && (
        <ClearSchedulesConfirmation
          scheduleCount={initialScheduleCount}
          checked={confirmClearSchedules}
          disabled={updateSchedule.isPending}
          testId="inline-schedule-clear-schedules-warning"
          onCheckedChange={setConfirmClearSchedules}
        />
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 pt-2 border-t border-slate-200">
        <fieldset className="min-w-0 rounded-md border border-slate-200 bg-white p-3">
          <legend className="float-left text-[11px] font-semibold uppercase tracking-wide text-slate-600 leading-5">
            Failure Guardrails
          </legend>
          <div className="mb-2.5 flex min-h-5 items-center justify-end gap-2">
            <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-600 cursor-pointer">
              <input
                type="checkbox"
                checked={autoPauseEnabled}
                onChange={(e) => {
                  setAutoPauseEnabled(e.target.checked);
                  setError(null);
                }}
                className="h-3.5 w-3.5 rounded border border-outline accent-indigo-600 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
              />
              Auto-pause enabled
            </label>
          </div>

          <div className="clear-both grid grid-cols-2 gap-2.5">
            <FormField
              id={warnCountId}
              label="Warn after failures"
              labelClassName="mb-1 text-slate-600 font-medium"
              error={warnCountError}
              errorLive="polite"
              errorCompact
            >
              {(fieldProps) => (
                <TextInput
                  {...fieldProps}
                  type="number"
                  min={1}
                  value={warnCountInput}
                  onChange={(e) => {
                    setWarnCountInput(e.target.value);
                    setError(null);
                  }}
                  className="w-full rounded-md px-2.5 py-1.5 text-xs"
                />
              )}
            </FormField>
            <FormField
              id={warnDaysId}
              label="Within days (warning)"
              labelClassName="mb-1 text-slate-600 font-medium"
              error={warnDaysError}
              errorLive="polite"
              errorCompact
            >
              {(fieldProps) => (
                <TextInput
                  {...fieldProps}
                  type="number"
                  min={1}
                  value={warnDaysInput}
                  onChange={(e) => {
                    setWarnDaysInput(e.target.value);
                    setError(null);
                  }}
                  className="w-full rounded-md px-2.5 py-1.5 text-xs"
                />
              )}
            </FormField>
            <FormField
              id={pauseCountId}
              label="Auto-pause after failures"
              labelClassName="mb-1 text-slate-600 font-medium"
              error={pauseCountError}
              errorLive="polite"
              errorCompact
              extraDescribedBy={warnPauseOrderInvalid ? `${warnCountId}-error` : undefined}
            >
              {(fieldProps) => (
                <TextInput
                  {...fieldProps}
                  invalid={fieldProps.invalid || warnPauseOrderInvalid}
                  type="number"
                  min={2}
                  disabled={!autoPauseEnabled}
                  value={pauseCountInput}
                  onChange={(e) => {
                    setPauseCountInput(e.target.value);
                    setError(null);
                  }}
                  className="w-full rounded-md px-2.5 py-1.5 text-xs disabled:opacity-50"
                />
              )}
            </FormField>
            <FormField
              id={pauseDaysId}
              label="Within days (auto-pause)"
              labelClassName="mb-1 text-slate-600 font-medium"
              error={pauseDaysError}
              errorLive="polite"
              errorCompact
            >
              {(fieldProps) => (
                <TextInput
                  {...fieldProps}
                  type="number"
                  min={1}
                  disabled={!autoPauseEnabled}
                  value={pauseDaysInput}
                  onChange={(e) => {
                    setPauseDaysInput(e.target.value);
                    setError(null);
                  }}
                  className="w-full rounded-md px-2.5 py-1.5 text-xs disabled:opacity-50"
                />
              )}
            </FormField>
          </div>
        </fieldset>

        <fieldset className="min-w-0 rounded-md border border-slate-200 bg-white p-3">
          <legend className="float-left text-[11px] font-semibold uppercase tracking-wide text-slate-600 leading-5">
            Retry Policy
          </legend>
          <div className="mb-2.5 flex min-h-5 items-center justify-end gap-2">
            <span className="text-[11px] text-slate-500">Per-partition backoff</span>
          </div>

          <div className="clear-both grid grid-cols-2 gap-2.5">
            <FormField
              id={retryMaxAttemptsId}
              label="Max attempts"
              labelClassName="mb-1 text-slate-600 font-medium"
              error={retryMaxAttemptsError}
              errorLive="polite"
              errorCompact
            >
              {(fieldProps) => (
                <TextInput
                  {...fieldProps}
                  type="number"
                  min={1}
                  max={20}
                  value={retryMaxAttemptsInput}
                  onChange={(e) => {
                    setRetryMaxAttemptsInput(e.target.value);
                    setError(null);
                  }}
                  className="w-full rounded-md px-2.5 py-1.5 text-xs"
                />
              )}
            </FormField>
            <FormField
              id={retryInitialDelayId}
              label="Initial delay (sec)"
              labelClassName="mb-1 text-slate-600 font-medium"
              error={retryInitialDelayError}
              errorLive="polite"
              errorCompact
              extraDescribedBy={retryDelayOrderInvalid ? `${retryMaxDelayId}-error` : undefined}
            >
              {(fieldProps) => (
                <TextInput
                  {...fieldProps}
                  invalid={fieldProps.invalid || retryDelayOrderInvalid}
                  type="number"
                  min={1}
                  max={3600}
                  value={retryInitialDelayInput}
                  onChange={(e) => {
                    setRetryInitialDelayInput(e.target.value);
                    setError(null);
                  }}
                  className="w-full rounded-md px-2.5 py-1.5 text-xs"
                />
              )}
            </FormField>
            <FormField
              id={retryMultiplierId}
              label="Backoff multiplier"
              labelClassName="mb-1 text-slate-600 font-medium"
              error={retryMultiplierError}
              errorLive="polite"
              errorCompact
            >
              {(fieldProps) => (
                <TextInput
                  {...fieldProps}
                  type="number"
                  min={1}
                  max={10}
                  step={0.5}
                  value={retryMultiplierInput}
                  onChange={(e) => {
                    setRetryMultiplierInput(e.target.value);
                    setError(null);
                  }}
                  className="w-full rounded-md px-2.5 py-1.5 text-xs"
                />
              )}
            </FormField>
            <FormField
              id={retryMaxDelayId}
              label="Max backoff (sec)"
              labelClassName="mb-1 text-slate-600 font-medium"
              error={retryMaxDelayError}
              errorLive="polite"
              errorCompact
            >
              {(fieldProps) => (
                <TextInput
                  {...fieldProps}
                  type="number"
                  min={1}
                  max={86400}
                  value={retryMaxDelayInput}
                  onChange={(e) => {
                    setRetryMaxDelayInput(e.target.value);
                    setError(null);
                  }}
                  className="w-full rounded-md px-2.5 py-1.5 text-xs"
                />
              )}
            </FormField>
          </div>

          {backoffPreview && (
            <p className="mt-2.5 text-[11px] font-mono text-slate-600 bg-slate-50 rounded px-2 py-1 border border-slate-200">
              {backoffPreview}
            </p>
          )}
        </fieldset>

        <PipelineExecutionLimitsSection
          idPrefix={executionLimitsIdPrefix}
          testId={`inline-schedule-execution-limits-${pipeline.id}`}
          previewTestId={`inline-schedule-execution-limits-preview-${pipeline.id}`}
          draft={executionLimits}
          validation={executionLimitsValidation}
          workerMemory={workerMemory}
          onRetryWorkerMemory={onRetryWorkerMemory}
          isRetryingWorkerMemory={isRetryingWorkerMemory}
          disabled={updateSchedule.isPending}
          onChange={(patch) => {
            setExecutionLimits((prev) => ({ ...prev, ...patch }));
            setError(null);
          }}
        />
      </div>

      <FormErrorSummary id={formErrorSummaryId} error={error ?? scheduleCountError} />

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1 border-t border-slate-200">
        <OutlinedButton type="button" onClick={discardScheduleChanges}>
          Cancel
        </OutlinedButton>
        <ActionButton
          type="submit"
          disabled={!canSave}
          pending={updateSchedule.isPending}
          preserveFocusWhenPending
          pendingLabel="Saving…"
        >
          Save Schedule
        </ActionButton>
      </div>
    </form>
  );
}
