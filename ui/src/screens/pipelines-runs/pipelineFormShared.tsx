import { useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { Check, ChevronUp, Info, Pencil, Plus, Trash } from 'lucide-react';
import { usePolicyVersion, useSiblingPolicyTables } from '../../api/hooks';
import type {
  DriftPolicy,
  Pipeline,
  PipelineScheduleEntryInput,
  PolicyColumnRule,
  PolicyDefinition,
  SinkRecord,
  TargetMode,
} from '../../api/types';
import {
  FieldError,
  FormField,
  OutlinedButton,
  Select,
  Switch,
  TextInput,
  focusFieldById,
} from '../../components/FormControls';
import {
  getPostJobListErrorId,
  getPostJobScriptFieldId,
  validatePostJobScripts,
  type PostJobScriptDraft,
  type PostJobScriptFocusRequest,
  type PostJobScriptsValidationResult,
} from '../../lib/postJobScriptsForm';
import {
  sinkDefaultNamespace,
  sinkKindFromRecord,
  validateDestinationNamingDraft,
  type DestinationNamingDraft,
  type DestinationNamingValidation,
  type SourceTableRef,
} from '../../lib/destinationNaming';
import { Tabs, type TabItem } from '../../components/Tabs';
import { LiveStatusRegion, LoadingStatus } from '../../components/LiveStatusRegion';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { useLiveAnnounce } from '../../context/LiveAnnouncerContext';
import { useListRemovalFocus } from '../../lib/useDismissFocusRestore';
import { useFocusHandoff } from '../../lib/useFocusHandoff';
import {
  DEFAULT_PRESET_CRON,
  SCHEDULE_INTERVAL_PRESETS,
  findSchedulePreset,
  formatScheduleTime,
  getTimeZoneOptions,
  validateCronExpression,
} from '../../lib/cron';
import { formatTargetMode } from '../../lib/presentation';
import { lazyWithRetry } from '../../lib/lazyWithRetry';
import { DRIFT_POLICY_LABELS } from './shared';

export {
  createExecutionLimitsDraft,
  PipelineExecutionLimitsSection,
  validateExecutionLimitsDraft,
  type ExecutionLimitsDraft,
} from '../../components/PipelineExecutionLimitsSection';

export {
  areDeadLetterPolicyDraftsEqual,
  createDeadLetterPolicyDraft,
  getFirstDeadLetterErrorFieldId,
  PipelineDeadLetterPolicySection,
  serializeDeadLetterPolicy,
  validateDeadLetterPolicyDraft,
  type DeadLetterPolicyDraft,
} from '../../components/PipelineDeadLetterPolicySection';

export const DestinationNamingSection = lazyWithRetry(
  () =>
    import('../../components/DestinationNamingSection').then((m) => ({
      default: m.DestinationNamingSection,
    })),
  { id: 'destination-naming-section' },
);

export const PostJobScriptsEditor = lazyWithRetry(
  () =>
    import('../../components/PostJobScriptsEditor').then((m) => ({
      default: m.PostJobScriptsEditor,
    })),
  { id: 'post-job-scripts-editor' },
);

export const EMPTY_PIPELINES: readonly Pipeline[] = [];

export type ScheduleMode = 'manual' | 'scheduled' | 'cron';

function initialScheduleMode(
  cron: string | null | undefined,
  defaultWhenEmpty: ScheduleMode = 'manual',
): ScheduleMode {
  const trimmed = cron?.trim() ?? '';
  if (!trimmed) return defaultWhenEmpty;
  return findSchedulePreset(trimmed) ? 'scheduled' : 'cron';
}

function serializeScheduleTimezone(mode: ScheduleMode, timezone: string): string | null {
  if (mode === 'manual') return null;
  const trimmed = timezone.trim();
  return !trimmed || trimmed === 'UTC' ? null : trimmed;
}

function validateScheduleCron(
  mode: ScheduleMode,
  cron: string,
  timezone: string,
): {
  trimmedCron: string;
  validation: ReturnType<typeof validateCronExpression> | null;
  cronError: string | null;
  isCronInvalid: boolean;
} {
  const trimmedCron = mode === 'manual' ? '' : cron.trim();
  const validation =
    mode !== 'manual' && trimmedCron
      ? validateCronExpression(trimmedCron, undefined, timezone)
      : null;
  const cronError = validation !== null && !validation.valid ? validation.error : null;
  const isCronInvalid = (mode === 'cron' && trimmedCron === '') || cronError !== null;
  return { trimmedCron, validation, cronError, isCronInvalid };
}

const SCHEDULE_MODE_TABS: readonly TabItem<ScheduleMode>[] = [
  { id: 'manual', label: 'Manual' },
  { id: 'scheduled', label: 'Scheduled' },
  { id: 'cron', label: 'Cron' },
];

const QUICK_PICK_PRESETS = SCHEDULE_INTERVAL_PRESETS.filter((preset) => preset.quickPick);

export function ScheduleEditorFields({
  cronFieldId,
  presetFieldId,
  mode,
  cron,
  timezone,
  duplicateError,
  duplicateErrorId,
  onModeChange,
  onCronChange,
  onTimezoneChange,
}: {
  cronFieldId: string;
  presetFieldId?: string;
  mode: ScheduleMode;
  cron: string;
  timezone: string;
  duplicateError?: string | null;
  duplicateErrorId?: string;
  onModeChange: (nextMode: ScheduleMode) => void;
  onCronChange: (nextCron: string) => void;
  onTimezoneChange: (nextTimezone: string) => void;
}) {
  const { trimmedCron, validation, cronError } = validateScheduleCron(mode, cron, timezone);
  const tzOptions = getTimeZoneOptions(timezone);
  const selectedPreset = findSchedulePreset(trimmedCron);
  const hasDuplicateError = Boolean(duplicateError);
  const duplicateDescribedBy = hasDuplicateError ? duplicateErrorId : undefined;

  const handleSelectMode = (nextMode: ScheduleMode) => {
    onModeChange(nextMode);
    if (nextMode === 'scheduled' && !findSchedulePreset(cron)) {
      onCronChange(DEFAULT_PRESET_CRON);
    }
  };

  return (
    <div className="space-y-2.5">
      <Tabs
        variant="segmented"
        tabs={SCHEDULE_MODE_TABS}
        activeTab={mode}
        onTabChange={handleSelectMode}
        ariaLabel="Schedule type"
        renderHeader={(tabList) => (
          <div className="space-y-1">
            <span className="block font-medium text-slate-700">Schedule type</span>
            {tabList}
          </div>
        )}
        renderPanel={(tabId) => {
          if (tabId === 'manual') {
            return <p className="text-slate-500">Manual-only execution (no scheduled runs).</p>;
          }

          if (tabId === 'scheduled') {
            return (
              <div className="space-y-2.5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="block space-y-1">
                    <span className="font-medium text-slate-700">Interval preset</span>
                    <Select
                      id={presetFieldId}
                      invalid={hasDuplicateError}
                      aria-describedby={duplicateDescribedBy}
                      value={selectedPreset?.cron ?? DEFAULT_PRESET_CRON}
                      onChange={(e) => onCronChange(e.target.value)}
                      className="w-full rounded-md px-2.5 py-1.5 text-xs"
                    >
                      {SCHEDULE_INTERVAL_PRESETS.map((preset) => (
                        <option key={preset.id} value={preset.cron}>
                          {preset.label}
                        </option>
                      ))}
                    </Select>
                  </label>
                  <label className="block space-y-1">
                    <span className="font-medium text-slate-700">Time zone</span>
                    <Select
                      invalid={hasDuplicateError}
                      aria-describedby={duplicateDescribedBy}
                      value={timezone}
                      onChange={(e) => onTimezoneChange(e.target.value)}
                      className="w-full rounded-md px-2.5 py-1.5 text-xs"
                    >
                      {tzOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </Select>
                  </label>
                </div>

                <div
                  role="group"
                  aria-label="Quick interval presets"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {QUICK_PICK_PRESETS.map((preset) => {
                    const active = trimmedCron === preset.cron;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        aria-pressed={active}
                        title={preset.label}
                        onClick={() => onCronChange(preset.cron)}
                        className={`rounded-full border px-2.5 py-0.5 text-[11px] transition-colors focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-600 ${
                          active
                            ? 'border-primary bg-indigo-50 font-semibold text-indigo-800'
                            : 'border-outline bg-white font-medium text-slate-600 hover:border-primary hover:text-slate-900'
                        }`}
                      >
                        {preset.shortLabel}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          }

          return (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <FormField
                id={cronFieldId}
                label="Cron expression (5-field)"
                error={cronError}
                errorLive="polite"
                extraDescribedBy={duplicateDescribedBy}
                labelClassName="font-medium text-slate-700"
              >
                {(fieldProps) => (
                  <TextInput
                    {...fieldProps}
                    invalid={fieldProps.invalid || hasDuplicateError}
                    value={cron}
                    onChange={(e) => onCronChange(e.target.value)}
                    placeholder="0 2 * * *"
                    className="w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
                  />
                )}
              </FormField>
              <label className="block space-y-1">
                <span className="font-medium text-slate-700">Time zone</span>
                <Select
                  invalid={hasDuplicateError}
                  aria-describedby={duplicateDescribedBy}
                  value={timezone}
                  onChange={(e) => onTimezoneChange(e.target.value)}
                  className="w-full rounded-md px-2.5 py-1.5 text-xs"
                >
                  {tzOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </Select>
              </label>
            </div>
          );
        }}
      />

      {mode !== 'manual' &&
        (validation ? (
          validation.valid ? (
            <p className="flex flex-wrap items-center gap-1 text-emerald-800 font-medium">
              <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>
                {mode === 'scheduled' ? 'Valid schedule' : 'Valid cron'} · {validation.description}{' '}
                · Next: {formatScheduleTime(validation.nextRunAt, timezone)}
              </span>
            </p>
          ) : mode !== 'cron' ? (
            <p className="text-rose-700 font-medium">{validation.error}</p>
          ) : null
        ) : (
          <p className="text-slate-500">
            Enter a 5-field cron expression (minute hour day-of-month month day-of-week).
          </p>
        ))}
    </div>
  );
}

export function sinkConfiguredClickHouseDatabase(
  sink: SinkRecord | null | undefined,
): string | null | undefined {
  if (!sink || sinkKindFromRecord(sink) !== 'clickhouse') return undefined;
  const cfg = sink.config;
  if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) {
    const rec = cfg as Record<string, unknown>;
    for (const key of ['database', 'default_database']) {
      const val = rec[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        return val.trim();
      }
    }
  }
  return null;
}

interface UsePipelineNamingPolicyTablesOptions {
  policyId: string | null;
  policyVersion: number | null;
  sinkId: string | null;
  selectedSink: SinkRecord | null;
  allPipelines: readonly Pipeline[];
  namingDraft: DestinationNamingDraft;
  excludePipelineId?: string;
}

export function usePipelineNamingPolicyTables({
  policyId,
  policyVersion,
  sinkId,
  selectedSink,
  allPipelines,
  namingDraft,
  excludePipelineId,
}: UsePipelineNamingPolicyTablesOptions) {
  const policyVersionQuery = usePolicyVersion(policyId, policyVersion);
  const siblingPolicyTables = useSiblingPolicyTables(
    sinkId,
    allPipelines,
    excludePipelineId ? { excludePipelineId } : undefined,
  );
  const policyTables: SourceTableRef[] = useMemo(
    () =>
      (policyVersionQuery.data?.version.definition.tables ?? []).map((t) => ({
        schema_name: t.schema_name,
        table_name: t.table_name,
      })),
    [policyVersionQuery.data],
  );
  const activePolicyTablesLoaded = Boolean(policyVersionQuery.data) && !policyVersionQuery.error;
  const policyTablesByKey = useMemo(() => {
    if (!policyId || policyVersion === null || !activePolicyTablesLoaded) {
      return siblingPolicyTables.policyTablesByKey;
    }
    const map = new Map(siblingPolicyTables.policyTablesByKey);
    map.set(`${policyId}:${policyVersion}`, policyTables);
    return map;
  }, [
    siblingPolicyTables.policyTablesByKey,
    policyId,
    policyVersion,
    activePolicyTablesLoaded,
    policyTables,
  ]);
  const namingValidation = useMemo(
    () =>
      validateDestinationNamingDraft(
        namingDraft,
        policyTables,
        sinkDefaultNamespace(selectedSink),
        sinkKindFromRecord(selectedSink),
      ),
    [namingDraft, policyTables, selectedSink],
  );
  const onRetry = () => {
    if (policyVersionQuery.error) void policyVersionQuery.refetch();
    if (siblingPolicyTables.hasError) void siblingPolicyTables.refetchFailed();
  };
  const isRetrying = policyVersionQuery.isFetching || siblingPolicyTables.isFetching;

  return {
    policyVersionQuery,
    siblingPolicyTables,
    policyTables,
    activePolicyTablesLoaded,
    policyTablesByKey,
    namingValidation,
    onRetry,
    isRetrying,
  };
}

interface PipelineFormPostJobValidationOptions {
  scripts: readonly PostJobScriptDraft[];
  idPrefix: string;
  setValidation: Dispatch<SetStateAction<PostJobScriptsValidationResult | null>>;
  setFocusRequest: Dispatch<SetStateAction<PostJobScriptFocusRequest | null>>;
}

interface ValidatePipelineFormSubmissionOptions {
  name: string;
  setNameError: Dispatch<SetStateAction<string | null>>;
  nameFieldId: string;
  isCronInvalid: boolean;
  cronFieldId: string;
  namingValidation: DestinationNamingValidation;
  namingFormatFieldId: string;
  namingPrefixFieldId: string;
  postJob?: PipelineFormPostJobValidationOptions;
}

export function validatePipelineFormSubmission({
  name,
  setNameError,
  nameFieldId,
  isCronInvalid,
  cronFieldId,
  namingValidation,
  namingFormatFieldId,
  namingPrefixFieldId,
  postJob,
}: ValidatePipelineFormSubmissionOptions): boolean {
  if (!name.trim()) {
    setNameError('Pipeline name is required.');
    focusFieldById(nameFieldId);
    return false;
  }
  setNameError(null);
  if (isCronInvalid) {
    focusFieldById(cronFieldId);
    return false;
  }
  if (postJob) {
    const scriptValidation = validatePostJobScripts(postJob.scripts);
    if (!scriptValidation.isValid) {
      postJob.setValidation(scriptValidation);
      const fieldId =
        scriptValidation.firstInvalidIndex !== null && scriptValidation.firstInvalidField !== null
          ? getPostJobScriptFieldId(
              postJob.idPrefix,
              scriptValidation.firstInvalidIndex,
              scriptValidation.firstInvalidField,
            )
          : getPostJobListErrorId(postJob.idPrefix);
      postJob.setFocusRequest((prev) => ({
        clientKey: scriptValidation.firstInvalidClientKey,
        fieldId,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
      return false;
    }
    postJob.setValidation(null);
  }
  if (!namingValidation.isValid) {
    focusFieldById(namingValidation.formatError ? namingFormatFieldId : namingPrefixFieldId);
    return false;
  }
  return true;
}

export const MAX_PIPELINE_SCHEDULES = 10;

const ADDITIONAL_SCHEDULE_DEFAULT_CRONS = [
  '0 2 * * 0,6',
  '0 */6 * * *',
  '0 * * * *',
  '*/15 * * * *',
  '0 9 * * 1-5',
  '0 0 * * 0',
  '0 4 * * *',
  '0 12 * * *',
  '0 18 * * *',
  '0 2 * * *',
];

export function ClearSchedulesConfirmation({
  scheduleCount,
  checked,
  disabled,
  testId,
  onCheckedChange,
}: {
  scheduleCount: number;
  checked: boolean;
  disabled: boolean;
  testId: string;
  onCheckedChange: (checked: boolean) => void;
}) {
  const isPlural = scheduleCount !== 1;
  return (
    <div
      data-testid={testId}
      className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2.5 text-amber-950 space-y-2"
    >
      <p role="alert" className="font-medium">
        Switching to Manual only will delete{' '}
        {isPlural ? `all ${scheduleCount} existing schedules` : '1 existing schedule'} when you
        save.
      </p>
      <label className="inline-flex items-center gap-2 cursor-pointer text-[11px] font-medium text-amber-900">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onCheckedChange(e.target.checked)}
          className="h-3.5 w-3.5 rounded border border-amber-400 accent-amber-700 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
        />
        {isPlural
          ? `Confirm deleting all ${scheduleCount} schedules`
          : 'Confirm deleting 1 schedule'}
      </label>
    </div>
  );
}

export interface ScheduleRowDraft {
  key: string;
  id: string | null;
  label: string;
  mode: ScheduleMode;
  cron: string;
  timezone: string;
  enabled: boolean;
}

function normalizedSchedulePairKey(cron: string, timezone: string): string {
  const normalizedCron = cron.trim().split(/\s+/).join(' ');
  const normalizedTz = timezone.trim() || 'UTC';
  return `${normalizedCron}|${normalizedTz}`;
}

interface BuildInitialScheduleRowsOptions {
  emptyMode?: ScheduleMode;
  forceEnabled?: boolean;
}

function buildInitialScheduleRows(
  pipeline: Pipeline,
  options?: BuildInitialScheduleRowsOptions,
): ScheduleRowDraft[] {
  const emptyMode = options?.emptyMode ?? 'scheduled';
  const forceEnabled = options?.forceEnabled;
  if (pipeline.schedules && pipeline.schedules.length > 0) {
    return pipeline.schedules.map((entry, idx) => ({
      key: entry.id || `schedule-init-${idx}`,
      id: entry.id,
      label: entry.label ?? '',
      mode: initialScheduleMode(entry.cron, 'scheduled'),
      cron: entry.cron,
      timezone: entry.timezone ?? 'UTC',
      enabled: forceEnabled !== undefined ? forceEnabled : entry.enabled,
    }));
  }
  if (pipeline.schedule_cron) {
    return [
      {
        key: 'schedule-init-0',
        id: null,
        label: '',
        mode: initialScheduleMode(pipeline.schedule_cron, 'scheduled'),
        cron: pipeline.schedule_cron,
        timezone: pipeline.schedule_timezone ?? 'UTC',
        enabled: forceEnabled !== undefined ? forceEnabled : pipeline.schedule_enabled,
      },
    ];
  }
  return [
    {
      key: 'schedule-init-0',
      id: null,
      label: '',
      mode: emptyMode,
      cron: emptyMode === 'manual' ? '' : DEFAULT_PRESET_CRON,
      timezone: 'UTC',
      enabled: forceEnabled !== undefined ? forceEnabled : true,
    },
  ];
}

interface EvaluatedScheduleRow {
  row: ScheduleRowDraft;
  check: ReturnType<typeof validateScheduleCron>;
  pairKey: string | null;
  isDuplicate: boolean;
  duplicateError: string | null;
}

export function evaluateScheduleRows(rows: readonly ScheduleRowDraft[]): {
  rowEvaluations: EvaluatedScheduleRow[];
  firstInvalidRow: EvaluatedScheduleRow | undefined;
  scheduleCountError: string | null;
  scheduleListError: string | null;
  hasInvalidCron: boolean;
  activeConfigurationCount: number;
} {
  const pairCounts = new Map<string, number>();
  const validated = rows.map((row) => {
    const check = validateScheduleCron(row.mode, row.cron, row.timezone);
    const pairKey =
      row.mode !== 'manual' && !check.isCronInvalid && check.trimmedCron !== ''
        ? normalizedSchedulePairKey(check.trimmedCron, row.timezone)
        : null;
    if (pairKey) {
      pairCounts.set(pairKey, (pairCounts.get(pairKey) ?? 0) + 1);
    }
    return { row, check, pairKey };
  });
  const rowEvaluations: EvaluatedScheduleRow[] = validated.map((item) => {
    const isDuplicate = item.pairKey !== null && (pairCounts.get(item.pairKey) ?? 0) > 1;
    const duplicateError = isDuplicate
      ? `Duplicate schedule for ${item.check.trimmedCron} (${item.row.timezone || 'UTC'}). Each schedule configuration must have a unique cron and timezone.`
      : null;
    return {
      ...item,
      isDuplicate,
      duplicateError,
    };
  });
  const firstInvalidRow = rowEvaluations.find(
    (entry) => entry.check.isCronInvalid || entry.isDuplicate,
  );
  const scheduleCountError =
    rows.length > MAX_PIPELINE_SCHEDULES
      ? `Pipelines support at most ${MAX_PIPELINE_SCHEDULES} schedule configurations.`
      : null;
  const scheduleListError =
    scheduleCountError ??
    rowEvaluations.find((entry) => entry.duplicateError)?.duplicateError ??
    null;
  const hasInvalidCron = rowEvaluations.some((entry) => entry.check.isCronInvalid);
  const activeConfigurationCount = rowEvaluations.filter(
    (entry) => entry.row.mode !== 'manual' && entry.check.trimmedCron !== '',
  ).length;
  return {
    rowEvaluations,
    firstInvalidRow,
    scheduleCountError,
    scheduleListError,
    hasInvalidCron,
    activeConfigurationCount,
  };
}

export function serializeScheduleRows(
  rowEvaluations: readonly EvaluatedScheduleRow[],
): PipelineScheduleEntryInput[] {
  const serialized: PipelineScheduleEntryInput[] = [];
  for (const entry of rowEvaluations) {
    if (entry.row.mode === 'manual' || entry.check.trimmedCron === '') {
      continue;
    }
    serialized.push({
      ...(entry.row.id ? { id: entry.row.id } : {}),
      label: entry.row.label.trim() ? entry.row.label.trim() : null,
      cron: entry.check.trimmedCron,
      timezone: serializeScheduleTimezone(entry.row.mode, entry.row.timezone),
      enabled: entry.row.enabled,
    });
  }
  return serialized;
}

export function areScheduleInputsEqual(
  a: readonly PipelineScheduleEntryInput[],
  b: readonly PipelineScheduleEntryInput[],
  options?: { ignoreEnabled?: boolean },
): boolean {
  if (a.length !== b.length) return false;
  const ignoreEnabled = options?.ignoreEnabled ?? false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (!left || !right) return false;
    if ((left.id ?? null) !== (right.id ?? null)) return false;
    if ((left.label ?? null) !== (right.label ?? null)) return false;
    if (left.cron !== right.cron) return false;
    if ((left.timezone ?? 'UTC') !== (right.timezone ?? 'UTC')) return false;
    if (!ignoreEnabled && Boolean(left.enabled) !== Boolean(right.enabled)) return false;
  }
  return true;
}

export function MultiScheduleListEditor({
  idPrefix,
  scopeId,
  rows,
  rowEvaluations,
  expandedKey,
  onExpandedKeyChange,
  onUpdateRow,
  onAddRow,
  onRemoveRow,
  disabled = false,
}: {
  idPrefix: string;
  scopeId?: string;
  rows: readonly ScheduleRowDraft[];
  rowEvaluations: readonly EvaluatedScheduleRow[];
  expandedKey: string | null;
  onExpandedKeyChange: (key: string | null) => void;
  onUpdateRow: (key: string, updater: (row: ScheduleRowDraft) => ScheduleRowDraft) => void;
  onAddRow: () => string | null;
  onRemoveRow: (key: string) => void;
  disabled?: boolean;
}) {
  const announce = useLiveAnnounce();
  const addConfigBtnRef = useRef<HTMLButtonElement | null>(null);
  const focusHandoff = useFocusHandoff([expandedKey, rows.length]);
  const { armRemovalFocus, getItemRef } = useListRemovalFocus({
    itemCount: rows.length,
    fallbackRef: addConfigBtnRef,
  });
  const scopeSuffix = scopeId ? `${scopeId}-` : '';

  const activeConfigurationCount = rowEvaluations.filter(
    (entry) => entry.row.mode !== 'manual' && entry.check.trimmedCron !== '',
  ).length;

  const handleAdd = () => {
    const newKey = onAddRow();
    if (!newKey) return;
    const nextCount = rows.length + 1;
    focusHandoff.requestFocus([`row-label:${newKey}`]);
    if (nextCount >= MAX_PIPELINE_SCHEDULES) {
      announce(
        `Added Schedule ${nextCount}. Maximum of ${MAX_PIPELINE_SCHEDULES} schedule configurations reached.`,
      );
    } else {
      announce(
        `Added Schedule ${nextCount}. ${nextCount} schedule ${nextCount === 1 ? 'configuration' : 'configurations'} total.`,
      );
    }
  };

  const handleRemove = (key: string, idx: number, displayLabel: string) => {
    const remainingCount = rows.length - 1;
    focusHandoff.cancelFocus();
    armRemovalFocus(idx);
    onRemoveRow(key);
    if (remainingCount === 0) {
      announce(
        `Removed ${displayLabel}. No recurring schedules configured. Saving will set this pipeline to Manual only.`,
      );
    } else {
      announce(
        `Removed ${displayLabel}. ${remainingCount} schedule ${remainingCount === 1 ? 'configuration' : 'configurations'} remaining.`,
      );
    }
  };

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-600">
            Schedule Configurations ({activeConfigurationCount})
          </span>
          {rows.length >= MAX_PIPELINE_SCHEDULES && (
            <span className="text-[11px] text-slate-500">Max {MAX_PIPELINE_SCHEDULES} reached</span>
          )}
        </div>
        <OutlinedButton
          ref={addConfigBtnRef}
          type="button"
          onClick={handleAdd}
          disabled={disabled || rows.length >= MAX_PIPELINE_SCHEDULES}
          disabledReason={
            rows.length >= MAX_PIPELINE_SCHEDULES
              ? `Maximum of ${MAX_PIPELINE_SCHEDULES} schedule configurations reached`
              : undefined
          }
          title={
            rows.length < MAX_PIPELINE_SCHEDULES ? 'Add another schedule configuration' : undefined
          }
          size="sm"
        >
          <Plus className="h-3 w-3" aria-hidden="true" />
          Add Configuration
        </OutlinedButton>
      </div>

      {rows.length === 0 ? (
        <div className="rounded-md border border-dashed border-slate-300 bg-white px-3 py-3 text-center text-slate-600">
          No recurring schedules configured. Saving will set this pipeline to Manual only.
        </div>
      ) : (
        <div className="space-y-2.5">
          {rowEvaluations.map((entry, idx) => {
            const { row, check, isDuplicate, duplicateError } = entry;
            const isExpanded = expandedKey === row.key;
            const displayLabel = row.label.trim() || `Schedule ${idx + 1}`;
            const effectiveRowEnabled =
              row.mode !== 'manual' && check.trimmedCron !== '' && row.enabled;
            const rowCronFieldId = `${idPrefix}-cron-${scopeSuffix}${row.key}`;
            const rowPresetFieldId = `${idPrefix}-preset-${scopeSuffix}${row.key}`;
            const rowDuplicateErrorId = `${idPrefix}-duplicate-error-${scopeSuffix}${row.key}`;
            const hasRowError = check.isCronInvalid || isDuplicate;

            if (!isExpanded) {
              return (
                <div
                  key={row.key}
                  data-testid={`schedule-config-row-${idx}`}
                  className={`flex flex-wrap items-center justify-between gap-3 rounded-md border px-3 py-2.5 bg-white ${
                    hasRowError ? 'border-rose-300 bg-rose-50/40' : 'border-slate-200'
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        hasRowError
                          ? 'bg-rose-500'
                          : effectiveRowEnabled
                            ? 'bg-emerald-500'
                            : 'bg-amber-400'
                      }`}
                      aria-hidden="true"
                    />
                    <span className="font-semibold text-slate-800 truncate">{displayLabel}</span>
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-700">
                      {row.mode === 'manual' ? 'Manual only' : check.trimmedCron || '—'}
                    </span>
                    {row.mode !== 'manual' && (
                      <span className="text-slate-500">{row.timezone || 'UTC'}</span>
                    )}
                    {hasRowError ? (
                      <span className="text-rose-700 font-medium">
                        · {duplicateError ?? check.cronError ?? 'Invalid cron'}
                      </span>
                    ) : effectiveRowEnabled && check.validation?.valid ? (
                      <span className="text-slate-500">
                        · Next: {formatScheduleTime(check.validation.nextRunAt, row.timezone)}
                      </span>
                    ) : row.mode !== 'manual' ? (
                      <span className="text-slate-500">· Paused</span>
                    ) : null}
                  </div>

                  <div className="flex items-center gap-2.5 shrink-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] font-medium text-slate-600">Active</span>
                      <Switch
                        size="sm"
                        checked={effectiveRowEnabled}
                        aria-label={`${displayLabel} active`}
                        disabled={disabled || row.mode === 'manual' || check.trimmedCron === ''}
                        onClick={() =>
                          onUpdateRow(row.key, (prev) => ({ ...prev, enabled: !prev.enabled }))
                        }
                      />
                    </div>
                    <button
                      ref={focusHandoff.register(`row-edit:${row.key}`)}
                      type="button"
                      disabled={disabled}
                      onClick={() => {
                        onExpandedKeyChange(row.key);
                        focusHandoff.requestFocus([
                          `row-collapse:${row.key}`,
                          `row-label:${row.key}`,
                        ]);
                      }}
                      aria-label={`Edit ${displayLabel}`}
                      className="inline-flex items-center justify-center rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 disabled:opacity-50"
                    >
                      <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                      ref={getItemRef(idx)}
                      type="button"
                      disabled={disabled}
                      onClick={() => handleRemove(row.key, idx, displayLabel)}
                      aria-label={`Remove ${displayLabel}`}
                      className="inline-flex items-center justify-center rounded-md p-1 text-slate-500 hover:bg-rose-50 hover:text-rose-700 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 disabled:opacity-50"
                    >
                      <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              );
            }

            return (
              <div
                key={row.key}
                data-testid={`schedule-config-row-${idx}`}
                className={`rounded-md border bg-white p-3 space-y-3 shadow-xs ${
                  hasRowError ? 'border-rose-300' : 'border-indigo-400 ring-1 ring-indigo-100'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-100">
                  <div className="flex items-center gap-2 flex-1 min-w-[200px]">
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        hasRowError
                          ? 'bg-rose-500'
                          : effectiveRowEnabled
                            ? 'bg-emerald-500'
                            : 'bg-amber-400'
                      }`}
                      aria-hidden="true"
                    />
                    <TextInput
                      ref={focusHandoff.register(`row-label:${row.key}`)}
                      type="text"
                      value={row.label}
                      disabled={disabled}
                      maxLength={120}
                      placeholder={`Schedule ${idx + 1} label (optional)`}
                      aria-label={`Configuration label for Schedule ${idx + 1}`}
                      onChange={(e) =>
                        onUpdateRow(row.key, (prev) => ({ ...prev, label: e.target.value }))
                      }
                      className="w-full max-w-xs rounded-md px-2.5 py-1 text-xs font-medium"
                    />
                  </div>
                  <div className="flex items-center gap-2.5 shrink-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] font-medium text-slate-700">
                        {rows.length === 1 ? 'Schedule active' : 'Active'}
                      </span>
                      <Switch
                        size="sm"
                        checked={effectiveRowEnabled}
                        aria-label={`${displayLabel} active`}
                        disabled={disabled || row.mode === 'manual' || check.trimmedCron === ''}
                        onClick={() =>
                          onUpdateRow(row.key, (prev) => ({ ...prev, enabled: !prev.enabled }))
                        }
                      />
                    </div>
                    {rows.length > 1 && (
                      <button
                        ref={focusHandoff.register(`row-collapse:${row.key}`)}
                        type="button"
                        disabled={disabled}
                        onClick={() => {
                          onExpandedKeyChange(null);
                          focusHandoff.requestFocus([`row-edit:${row.key}`]);
                        }}
                        aria-label={`Collapse ${displayLabel}`}
                        className="inline-flex items-center justify-center rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 disabled:opacity-50"
                      >
                        <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    )}
                    <button
                      ref={getItemRef(idx)}
                      type="button"
                      disabled={disabled}
                      onClick={() => handleRemove(row.key, idx, displayLabel)}
                      aria-label={`Remove ${displayLabel}`}
                      className="inline-flex items-center justify-center rounded-md p-1 text-slate-500 hover:bg-rose-50 hover:text-rose-700 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 disabled:opacity-50"
                    >
                      <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <div>
                  <ScheduleEditorFields
                    cronFieldId={rowCronFieldId}
                    presetFieldId={rowPresetFieldId}
                    mode={row.mode}
                    cron={row.cron}
                    timezone={row.timezone}
                    duplicateError={duplicateError}
                    duplicateErrorId={rowDuplicateErrorId}
                    onModeChange={(nextMode) =>
                      onUpdateRow(row.key, (prev) => ({ ...prev, mode: nextMode }))
                    }
                    onCronChange={(nextCron) =>
                      onUpdateRow(row.key, (prev) => ({ ...prev, cron: nextCron }))
                    }
                    onTimezoneChange={(nextTimezone) =>
                      onUpdateRow(row.key, (prev) => ({ ...prev, timezone: nextTimezone }))
                    }
                  />

                  <FieldError
                    id={rowDuplicateErrorId}
                    error={duplicateError}
                    live="polite"
                    className="rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px]"
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function pickNextScheduleDefaultCron(rows: readonly ScheduleRowDraft[]): string {
  const usedPairs = new Set(
    rows
      .filter((r) => r.mode !== 'manual')
      .map((r) => normalizedSchedulePairKey(r.cron, r.timezone)),
  );
  for (const candidate of ADDITIONAL_SCHEDULE_DEFAULT_CRONS) {
    if (!usedPairs.has(normalizedSchedulePairKey(candidate, 'UTC'))) {
      return candidate;
    }
  }
  return DEFAULT_PRESET_CRON;
}

interface UseScheduleRowDraftsOptions {
  pipeline: Pipeline | null;
  initialOptions?: BuildInitialScheduleRowsOptions;
  newRowEnabled?: boolean | ((serialized: readonly PipelineScheduleEntryInput[]) => boolean);
  onMutate?: () => void;
  onAdd?: () => void;
  onRemove?: (nextRows: readonly ScheduleRowDraft[]) => void;
}

function areScheduleRowsEqual(
  a: readonly ScheduleRowDraft[],
  b: readonly ScheduleRowDraft[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (!left || !right) return false;
    if (
      left.id !== right.id ||
      left.label !== right.label ||
      left.mode !== right.mode ||
      left.cron !== right.cron ||
      left.timezone !== right.timezone ||
      left.enabled !== right.enabled
    ) {
      return false;
    }
  }
  return true;
}

export function useScheduleRowDrafts({
  pipeline,
  initialOptions,
  newRowEnabled,
  onMutate,
  onAdd,
  onRemove,
}: UseScheduleRowDraftsOptions) {
  const nextScheduleRowKeyRef = useRef(1);
  const [initialScheduleRows] = useState<ScheduleRowDraft[]>(() =>
    pipeline ? buildInitialScheduleRows(pipeline, initialOptions) : [],
  );
  const [scheduleRows, setScheduleRows] = useState<ScheduleRowDraft[]>(() => initialScheduleRows);
  const [expandedScheduleKey, setExpandedScheduleKey] = useState<string | null>(
    () => initialScheduleRows.at(-1)?.key ?? null,
  );
  const initialSerializedSchedules = useMemo(
    () => serializeScheduleRows(evaluateScheduleRows(initialScheduleRows).rowEvaluations),
    [initialScheduleRows],
  );
  const {
    rowEvaluations,
    firstInvalidRow,
    scheduleCountError,
    scheduleListError,
    hasInvalidCron,
    activeConfigurationCount,
  } = useMemo(() => evaluateScheduleRows(scheduleRows), [scheduleRows]);
  const currentSerializedSchedules = useMemo(
    () => serializeScheduleRows(rowEvaluations),
    [rowEvaluations],
  );
  const isScheduleInvalid = hasInvalidCron || scheduleListError !== null;
  const hasAnyScheduledRow = scheduleRows.some((row) => row.mode !== 'manual');
  const hasScheduleDraftChanges = !areScheduleRowsEqual(initialScheduleRows, scheduleRows);

  const handleUpdateScheduleRow = (
    key: string,
    updater: (row: ScheduleRowDraft) => ScheduleRowDraft,
  ) => {
    setScheduleRows((prev) => prev.map((row) => (row.key === key ? updater(row) : row)));
    onMutate?.();
  };

  const handleAddScheduleRow = (): string | null => {
    if (scheduleRows.length >= MAX_PIPELINE_SCHEDULES) return null;
    const newKey = `schedule-new-${nextScheduleRowKeyRef.current++}`;
    const defaultCron = pickNextScheduleDefaultCron(scheduleRows);
    const enabled =
      typeof newRowEnabled === 'function'
        ? newRowEnabled(currentSerializedSchedules)
        : (newRowEnabled ?? true);
    setScheduleRows((prev) => [
      ...prev,
      {
        key: newKey,
        id: null,
        label: '',
        mode: 'scheduled',
        cron: defaultCron,
        timezone: 'UTC',
        enabled,
      },
    ]);
    setExpandedScheduleKey(newKey);
    onAdd?.();
    onMutate?.();
    return newKey;
  };

  const handleRemoveScheduleRow = (key: string) => {
    const next = scheduleRows.filter((row) => row.key !== key);
    setScheduleRows(next);
    if (expandedScheduleKey === key) {
      setExpandedScheduleKey(next.at(-1)?.key ?? null);
    }
    onRemove?.(next);
    onMutate?.();
  };

  return {
    scheduleRows,
    setScheduleRows,
    expandedScheduleKey,
    setExpandedScheduleKey,
    initialSerializedSchedules,
    currentSerializedSchedules,
    rowEvaluations,
    firstInvalidRow,
    scheduleCountError,
    scheduleListError,
    hasInvalidCron,
    activeConfigurationCount,
    isScheduleInvalid,
    hasAnyScheduledRow,
    hasScheduleDraftChanges,
    handleUpdateScheduleRow,
    handleAddScheduleRow,
    handleRemoveScheduleRow,
  };
}

export const DRIFT_POLICY_OPTIONS: readonly { value: DriftPolicy; label: string }[] = [
  { value: 'warn', label: DRIFT_POLICY_LABELS.warn },
  { value: 'block_breaking', label: DRIFT_POLICY_LABELS.block_breaking },
  { value: 'block_all', label: DRIFT_POLICY_LABELS.block_all },
];

const PRE_RUN_FRESHNESS_LIMIT_OPTIONS: readonly { value: number; label: string }[] = [
  { value: 300, label: '5 minutes' },
  { value: 900, label: '15 minutes' },
  { value: 1800, label: '30 minutes' },
  { value: 3600, label: '1 hour' },
  { value: 21600, label: '6 hours' },
  { value: 86400, label: '24 hours' },
];

function formatFreshnessLimitLong(secs: number): string {
  if (secs % 3600 === 0) {
    const hours = secs / 3600;
    return hours === 1 ? '1 hour' : `${hours} hours`;
  }
  if (secs % 60 === 0) {
    const mins = secs / 60;
    return mins === 1 ? '1 minute' : `${mins} minutes`;
  }
  return `${secs} seconds`;
}

export function PreRunFreshnessFields({
  idPrefix,
  isScheduled,
  enabled,
  limitSecs,
  onEnabledChange,
  onLimitSecsChange,
}: {
  idPrefix: string;
  isScheduled: boolean;
  enabled: boolean;
  limitSecs: number;
  onEnabledChange: (next: boolean) => void;
  onLimitSecsChange: (next: number) => void;
}) {
  if (!isScheduled) {
    return (
      <div
        data-testid={`${idPrefix}-pre-run-freshness`}
        className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-100/70 px-3 py-2 text-[11px] text-slate-600"
      >
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
        <p>Pre-run schema checks apply only to scheduled runs.</p>
      </div>
    );
  }
  const hasPreset = PRE_RUN_FRESHNESS_LIMIT_OPTIONS.some((opt) => opt.value === limitSecs);
  const selectId = `${idPrefix}-freshness-limit`;
  const switchHelpId = `${idPrefix}-pre-run-freshness-help`;
  const limitHelpId = `${idPrefix}-freshness-limit-help`;
  return (
    <fieldset
      data-testid={`${idPrefix}-pre-run-freshness`}
      className="min-w-0 rounded-lg border border-emerald-200/90 bg-emerald-50/45 p-3 space-y-2.5"
    >
      <legend className="sr-only">Pre-run schema check</legend>
      <div className="flex items-start justify-between gap-3">
        <div>
          <p aria-hidden="true" className="text-xs font-semibold text-emerald-950">
            Pre-run schema check
          </p>
          <p id={switchHelpId} className="text-[11px] text-slate-600">
            Verify schema freshness before scheduled runs
          </p>
        </div>
        <Switch
          size="sm"
          checked={enabled}
          aria-label="Pre-run schema check"
          aria-describedby={switchHelpId}
          onClick={() => onEnabledChange(!enabled)}
        />
      </div>
      <label htmlFor={selectId} className="block">
        <span className="font-medium text-slate-700">Freshness limit</span>
        <Select
          id={selectId}
          value={String(limitSecs)}
          disabled={!enabled}
          aria-describedby={limitHelpId}
          onChange={(e) => {
            const parsed = Number.parseInt(e.target.value, 10);
            if (Number.isFinite(parsed)) onLimitSecsChange(parsed);
          }}
          className="mt-1 w-full rounded-md px-2 py-1"
        >
          {!hasPreset && (
            <option value={String(limitSecs)}>{formatFreshnessLimitLong(limitSecs)}</option>
          )}
          {PRE_RUN_FRESHNESS_LIMIT_OPTIONS.map((opt) => (
            <option key={opt.value} value={String(opt.value)}>
              {opt.label}
            </option>
          ))}
        </Select>
      </label>
      <p id={limitHelpId} className="text-[11px] text-slate-600">
        {enabled
          ? `Queues a source scan before starting if the latest snapshot is older than ${formatFreshnessLimitLong(limitSecs)}.`
          : 'Disabled — scheduled runs will evaluate schema drift against the last recorded snapshot.'}
      </p>
    </fieldset>
  );
}

export interface IncrementalColumnRenamePreview {
  sourceColumn: string;
  fromOutputName: string;
  toOutputName: string;
}

export interface IncrementalTableBackfillPreview {
  schemaName: string;
  tableName: string;
  addedColumns: string[];
  renamedColumns: IncrementalColumnRenamePreview[];
}

export interface IncrementalBackfillPreview {
  fromVersion: number;
  toVersion: number;
  affectedTables: IncrementalTableBackfillPreview[];
  unchangedIncrementalTables: string[];
}

function effectiveColumnOutputName(col: PolicyColumnRule): string {
  const trimmed = col.output_name?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : col.column;
}

export function computeIncrementalBackfillPreview(
  fromVersion: number,
  toVersion: number,
  oldDefinition: PolicyDefinition | null | undefined,
  newDefinition: PolicyDefinition | null | undefined,
): IncrementalBackfillPreview | null {
  if (!oldDefinition || !newDefinition || toVersion <= fromVersion) {
    return null;
  }

  const oldTables = new Map(
    oldDefinition.tables.map((t) => [`${t.schema_name}\0${t.table_name}`, t]),
  );

  const affectedTables: IncrementalTableBackfillPreview[] = [];
  const unchangedIncrementalTables: string[] = [];

  for (const newTable of newDefinition.tables) {
    if (newTable.mode !== 'incremental') continue;
    const oldTable = oldTables.get(`${newTable.schema_name}\0${newTable.table_name}`);
    if (!oldTable || oldTable.mode !== 'incremental') continue;

    const oldActiveByColumn = new Map<string, string>();
    for (const col of oldTable.columns) {
      if (col.action === 'drop') continue;
      oldActiveByColumn.set(col.column, effectiveColumnOutputName(col));
    }
    const oldOutputNames = new Set(oldActiveByColumn.values());

    const addedColumns: string[] = [];
    const renamedColumns: IncrementalColumnRenamePreview[] = [];

    for (const col of newTable.columns) {
      if (col.action === 'drop') continue;
      const newOutput = effectiveColumnOutputName(col);
      const oldOutput = oldActiveByColumn.get(col.column);
      if (oldOutput !== undefined) {
        if (oldOutput !== newOutput) {
          renamedColumns.push({
            sourceColumn: col.column,
            fromOutputName: oldOutput,
            toOutputName: newOutput,
          });
        }
      } else if (!oldOutputNames.has(newOutput)) {
        addedColumns.push(newOutput);
      }
    }

    addedColumns.sort();
    renamedColumns.sort((a, b) => a.sourceColumn.localeCompare(b.sourceColumn));

    if (addedColumns.length > 0 || renamedColumns.length > 0) {
      affectedTables.push({
        schemaName: newTable.schema_name,
        tableName: newTable.table_name,
        addedColumns,
        renamedColumns,
      });
    } else {
      unchangedIncrementalTables.push(`${newTable.schema_name}.${newTable.table_name}`);
    }
  }

  affectedTables.sort(
    (a, b) => a.schemaName.localeCompare(b.schemaName) || a.tableName.localeCompare(b.tableName),
  );
  unchangedIncrementalTables.sort();

  return {
    fromVersion,
    toVersion,
    affectedTables,
    unchangedIncrementalTables,
  };
}

export function BackfillNewColumnsField({
  idPrefix,
  enabled,
  disabled = false,
  onEnabledChange,
  preview,
  isPreviewComparisonActive,
  comparisonVersions = null,
  isPreviewLoading = false,
  previewError = null,
  onRetryPreview,
  isRetryingPreview = false,
}: {
  idPrefix: string;
  enabled: boolean;
  disabled?: boolean;
  onEnabledChange: (next: boolean) => void;
  preview?: IncrementalBackfillPreview | null;
  isPreviewComparisonActive?: boolean;
  comparisonVersions?: { fromVersion: number; toVersion: number } | null;
  isPreviewLoading?: boolean;
  previewError?: unknown;
  onRetryPreview?: () => void;
  isRetryingPreview?: boolean;
}) {
  const switchHelpId = `${idPrefix}-backfill-new-columns-help`;
  const comparisonActive =
    enabled && (isPreviewComparisonActive ?? Boolean(preview || isPreviewLoading || previewError));
  const hasPreviewError = Boolean(comparisonActive && previewError);
  const showLoadingSkeleton = Boolean(comparisonActive && !hasPreviewError && isPreviewLoading);
  const hasAffectedTables = Boolean(
    comparisonActive &&
    !hasPreviewError &&
    !showLoadingSkeleton &&
    preview &&
    preview.affectedTables.length > 0,
  );
  const hasZeroImpactPreview = Boolean(
    comparisonActive &&
    !hasPreviewError &&
    !showLoadingSkeleton &&
    preview &&
    preview.affectedTables.length === 0,
  );
  const versionRangeLabel = comparisonVersions
    ? ` (v${comparisonVersions.fromVersion} -> v${comparisonVersions.toVersion})`
    : preview
      ? ` (v${preview.fromVersion} -> v${preview.toVersion})`
      : '';
  const zeroImpactStatusMessage =
    hasZeroImpactPreview && preview
      ? `No incremental watermark resets required (v${preview.fromVersion} -> v${preview.toVersion}). Existing watermarks stay intact.`
      : null;

  return (
    <fieldset
      data-testid={`${idPrefix}-backfill-new-columns`}
      className="min-w-0 rounded-lg border border-emerald-200/90 bg-emerald-50/45 p-3 space-y-2.5"
    >
      <legend className="sr-only">Backfill new columns</legend>
      <LoadingStatus active={showLoadingSkeleton} as="p" className="sr-only">
        Checking incremental table impact{versionRangeLabel}…
      </LoadingStatus>
      <LiveStatusRegion
        variant="inline"
        tone="success"
        message={zeroImpactStatusMessage}
        className="sr-only"
      />
      <div className="flex items-start justify-between gap-3">
        <div>
          <p aria-hidden="true" className="text-xs font-semibold text-emerald-950">
            Backfill new columns
          </p>
          <p id={switchHelpId} className="text-[11px] text-slate-600">
            Automatically reset table watermarks when a promoted policy adds or renames columns on
            incremental tables
          </p>
        </div>
        <Switch
          size="sm"
          checked={enabled}
          disabled={disabled}
          aria-label="Backfill new columns"
          aria-describedby={switchHelpId}
          onClick={() => onEnabledChange(!enabled)}
        />
      </div>
      {showLoadingSkeleton && (
        <div
          data-testid={`${idPrefix}-backfill-preview-loading`}
          aria-busy="true"
          className="rounded-lg border border-emerald-200/80 bg-white px-3 py-2.5 space-y-2 text-[11px]"
        >
          <div className="space-y-1.5" aria-hidden="true">
            <div className="h-3 w-3/4 rounded bg-slate-200/80 animate-pulse" />
            <div className="h-3 w-1/2 rounded bg-slate-200/80 animate-pulse" />
          </div>
          <p className="text-slate-600">Checking incremental table impact{versionRangeLabel}…</p>
        </div>
      )}
      {hasPreviewError && (
        <QueryErrorBanner
          error={previewError}
          title="Unable to load policy versions for backfill preview. Saving is paused until the preview loads or backfill is disabled."
          onRetry={onRetryPreview}
          isRetrying={isRetryingPreview}
          tone="error"
          compact
          testId={`${idPrefix}-backfill-preview-error`}
        />
      )}
      {hasAffectedTables && preview && (
        <>
          <div
            data-testid={`${idPrefix}-backfill-preview`}
            role="status"
            className="rounded-lg border border-emerald-200 bg-white px-3 py-2.5 space-y-1.5 text-[11px]"
          >
            <div className="flex items-center gap-1.5 font-medium text-slate-900">
              <Info className="h-3.5 w-3.5 shrink-0 text-emerald-700" aria-hidden="true" />
              <span>
                One-time full backfill queued on save (v{preview.fromVersion} -&gt; v
                {preview.toVersion})
              </span>
            </div>
            <ul className="space-y-1 text-slate-700">
              {preview.affectedTables.map((table) => {
                const fullName = `${table.schemaName}.${table.tableName}`;
                const changeParts: string[] = [];
                if (table.addedColumns.length === 1) {
                  changeParts.push(`Added column ${table.addedColumns[0]}`);
                } else if (table.addedColumns.length > 1) {
                  changeParts.push(`Added columns ${table.addedColumns.join(', ')}`);
                }
                for (const renamed of table.renamedColumns) {
                  changeParts.push(
                    `Renamed column ${renamed.fromOutputName} -> ${renamed.toOutputName}`,
                  );
                }
                return (
                  <li key={fullName} className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                    <span className="font-mono font-semibold text-slate-900">{fullName}</span>
                    <span aria-hidden="true" className="text-slate-400">
                      ·
                    </span>
                    <span className="font-mono text-slate-700">{changeParts.join(', ')}</span>
                    <span aria-hidden="true" className="text-slate-400">
                      ·
                    </span>
                    <span className="font-mono font-medium text-emerald-800">
                      Watermark reset → Full refresh
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
          {preview.unchangedIncrementalTables.length > 0 && (
            <p className="text-[11px] text-slate-600">
              Unchanged incremental tables (
              <span className="font-mono">{preview.unchangedIncrementalTables.join(', ')}</span>)
              keep their existing watermarks.
            </p>
          )}
        </>
      )}
      {hasZeroImpactPreview && preview && (
        <div
          data-testid={`${idPrefix}-backfill-preview-empty`}
          className="rounded-lg border border-emerald-200 bg-white px-3 py-2.5 space-y-1 text-[11px]"
        >
          <div className="flex items-center gap-1.5 font-medium text-slate-900">
            <Check className="h-3.5 w-3.5 shrink-0 text-emerald-700" aria-hidden="true" />
            <span>
              No incremental watermark resets required (v{preview.fromVersion} -&gt; v
              {preview.toVersion})
            </span>
          </div>
          <p className="text-slate-600">
            {preview.unchangedIncrementalTables.length > 0 ? (
              <>
                Existing watermarks stay intact for all incremental tables (
                <span className="font-mono">{preview.unchangedIncrementalTables.join(', ')}</span>).
              </>
            ) : (
              'No incremental tables need a watermark reset. Existing watermarks stay intact.'
            )}
          </p>
        </div>
      )}
    </fieldset>
  );
}

export function ReadOnlyTargetModeField({ targetMode }: { targetMode: TargetMode | null }) {
  return (
    <div>
      <span className="block font-medium text-slate-700">Target mode</span>
      <div
        data-testid="readonly-target-mode"
        className="mt-1 flex min-h-[30px] items-center gap-2 rounded-md border border-slate-200 bg-slate-100/80 px-2.5 py-1"
      >
        <span className="inline-flex items-center rounded-full bg-slate-200/80 px-2 py-0.5 font-mono text-[11px] font-medium text-slate-700">
          {targetMode ? formatTargetMode(targetMode) : '—'}
        </span>
        <span className="text-[11px] text-slate-600">Inherited from policy</span>
      </div>
    </div>
  );
}
