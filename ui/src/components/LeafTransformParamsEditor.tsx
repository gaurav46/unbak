import {
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import type {
  CategoricalDpPreviewSummary,
  CategoricalPartitionPreviewSummary,
  ClassificationLabel,
  ColumnAction,
  ContinuousDistributionPreviewSummary,
  CustomCategoryValue,
  FakeKind,
  GeneralizeMode,
  LogicalTypeParam,
  NoiseMode,
  PolicyEnvironment,
  SecretRef,
  TransformParams,
} from '../api/types';
import {
  DEFAULT_FAKE_EMAIL_DOMAIN,
  defaultCustomCategories,
  FAKE_KINDS,
  formatFakeKind,
  isEmailFakeKind,
  MAX_EMAIL_DOMAIN_LEN,
  SIMPLE_CAST_TYPES,
  validateEmailDomain,
  validateFindAndReplaceParams,
  validateIntegerKeyBounds,
  validateRandomTimestampBounds,
  validateSequenceGroupName,
} from '../lib/transformParams';
import { Info, TriangleExclamationPoint } from 'lucide-react';
import {
  DEFAULT_CATEGORICAL_DP_EPSILON,
  DEFAULT_CATEGORICAL_DP_MIN_CATEGORY_COUNT,
  DEFAULT_CONTINUOUS_DP_EPSILON,
  DEFAULT_CONTINUOUS_DP_MIN_PARTITION_SIZE,
  getEventTimestampsPartitionColumnBlockReason,
  MAX_CATEGORICAL_DP_EPSILON,
  MAX_CATEGORICAL_DP_MIN_CATEGORY_COUNT,
  MAX_CONTINUOUS_DP_EPSILON,
  MAX_CONTINUOUS_DP_MIN_PARTITION_SIZE,
  MAX_LOWER_ENV_CATEGORICAL_DP_EPSILON,
  MAX_LOWER_ENV_CONTINUOUS_DP_EPSILON,
  MIN_CATEGORICAL_DP_EPSILON,
  MIN_CATEGORICAL_DP_MIN_CATEGORY_COUNT,
  MIN_CONTINUOUS_DP_EPSILON,
  MIN_CONTINUOUS_DP_MIN_PARTITION_SIZE,
  MIN_LOWER_ENV_CATEGORICAL_DP_MIN_CATEGORY_COUNT,
  MIN_LOWER_ENV_CONTINUOUS_DP_MIN_PARTITION_SIZE,
} from '../lib/lowerEnvGuardrails';
import { useDismissFocusRestore, useListRemovalFocus } from '../lib/useDismissFocusRestore';
import {
  Checkbox,
  ClearableTextInput,
  FieldError,
  FormField,
  Select,
  Switch,
  TextInput,
  mergeDescribedBy,
} from './FormControls';
import { LiveStatusRegion } from './LiveStatusRegion';
import { QueryBackedSelect, type PickerQueryStatus } from './PickerQueryState';
import {
  addPartitionColumnParams,
  computePartitionCapMetrics,
  MaxPartitionsField,
  PartitionByField,
  PartitionCardinalityPreview,
  removePartitionColumnParams,
  updateMaxPartitionsParams,
  validateMaxPartitionsDraft,
} from './PartitionControls';

type TemporalGeneralizeModeKey =
  'year_only' | 'month_only' | 'day_only' | 'hour_only' | 'minute_only' | 'second_only';

type GeneralizeModeKey = '' | 'zip3_safe_harbor' | TemporalGeneralizeModeKey | 'bucket';

interface TemporalGeneralizeExample {
  before: string;
  after: string;
  description: string;
}

const TEMPORAL_GENERALIZE_EXAMPLES: Record<TemporalGeneralizeModeKey, TemporalGeneralizeExample> = {
  year_only: {
    before: '2026-08-19 14:37:22',
    after: '2026-01-01 00:00:00',
    description: 'Preserves annual cohorts while clearing month, day, and time',
  },
  month_only: {
    before: '2026-08-19 14:37:22',
    after: '2026-08-01 00:00:00',
    description: 'Preserves monthly cohorts while clearing day and time',
  },
  day_only: {
    before: '2026-08-19 14:37:22',
    after: '2026-08-19 00:00:00',
    description: 'Preserves calendar date while clearing time of day',
  },
  hour_only: {
    before: '2026-08-19 14:37:22',
    after: '2026-08-19 14:00:00',
    description: 'Preserves date and hour while clearing minutes and seconds',
  },
  minute_only: {
    before: '2026-08-19 14:37:22',
    after: '2026-08-19 14:37:00',
    description: 'Preserves date, hour, and minute while clearing seconds',
  },
  second_only: {
    before: '2026-08-19 14:37:22.456',
    after: '2026-08-19 14:37:22.000',
    description: 'Preserves whole seconds while clearing sub-second precision',
  },
};

function isTemporalGeneralizeModeKey(key: GeneralizeModeKey): key is TemporalGeneralizeModeKey {
  return key in TEMPORAL_GENERALIZE_EXAMPLES;
}

type CastTypeKey = '' | (typeof SIMPLE_CAST_TYPES)[number] | 'decimal' | 'fixed_size_binary';

interface NumericDraft {
  source: string;
  value: string;
}

interface IndexedDraftMap {
  source: string;
  values: Record<number, string>;
}

function parseIntegerDraft(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseFiniteNumberDraft(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function generalizeModeKey(mode: GeneralizeMode | null | undefined): GeneralizeModeKey {
  if (!mode) return '';
  if (typeof mode === 'string') return mode;
  if ('bucket' in mode) return 'bucket';
  return '';
}

function castTypeKey(target: LogicalTypeParam | null | undefined): CastTypeKey {
  if (!target) return '';
  if (typeof target === 'string') return target;
  if ('decimal' in target) return 'decimal';
  if ('fixed_size_binary' in target) return 'fixed_size_binary';
  return '';
}

export interface KeyReferenceFieldProps {
  id?: string;
  testId?: string;
  label: string;
  emptyOptionLabel: string;
  placeholder: string;
  value: string | null | undefined;
  tokenizationKeys: readonly SecretRef[];
  canReadKeys: boolean;
  keysQueryStatus?: PickerQueryStatus;
  editable: boolean;
  compact?: boolean;
  required?: boolean;
  error?: string | null;
  showUnregisteredBadge?: boolean;
  /** Optional helper text rendered below the control and linked via `aria-describedby`. */
  hint?: ReactNode;
  hintClassName?: string;
  /** Additional external element ID(s) to merge into `aria-describedby`. */
  'aria-describedby'?: string;
  onChange: (nextKey: string | null) => void;
}

export function KeyReferenceField({
  id,
  testId,
  label,
  emptyOptionLabel,
  placeholder,
  value,
  tokenizationKeys,
  canReadKeys,
  keysQueryStatus,
  editable,
  compact = false,
  required = false,
  error,
  showUnregisteredBadge = false,
  hint,
  hintClassName,
  'aria-describedby': ariaDescribedBy,
  onChange,
}: KeyReferenceFieldProps) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const trimmedValue = value?.trim() ?? '';
  const useSelect = canReadKeys || tokenizationKeys.length > 0;
  const isUnregistered =
    useSelect && trimmedValue.length > 0 && !tokenizationKeys.some((k) => k.name === trimmedValue);
  const hasHint = hint !== undefined && hint !== null && hint !== false && hint !== '';
  const hintId = `${controlId}-hint`;
  const hasValidationError = Boolean(error?.trim());
  const validationErrorId = `${controlId}-validation-error`;
  const hasKeysQueryError = Boolean(!keysQueryStatus?.isLoading && keysQueryStatus?.error);
  const errorBannerId = hasKeysQueryError ? `${controlId}-error` : undefined;
  const describedBy = mergeDescribedBy(
    ariaDescribedBy,
    hasHint && hintId,
    hasValidationError && validationErrorId,
  );
  const fallbackDescribedBy = mergeDescribedBy(describedBy, errorBannerId);

  return (
    <div className={compact ? 'space-y-1' : 'space-y-1.5'}>
      <div className="flex items-center justify-between gap-2">
        <label
          htmlFor={controlId}
          className={
            compact
              ? 'block text-[11px] font-medium text-slate-700'
              : 'block text-xs font-medium text-slate-700'
          }
        >
          {label}
          {required && (
            <>
              <span className="ml-0.5 text-rose-600" aria-hidden="true">
                *
              </span>
              <span className="sr-only"> (required)</span>
            </>
          )}
        </label>
        {showUnregisteredBadge && isUnregistered && (
          <span className="inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-700">
            Unregistered
          </span>
        )}
      </div>
      {useSelect ? (
        <QueryBackedSelect
          id={controlId}
          data-testid={testId}
          aria-describedby={describedBy}
          required={required}
          aria-required={required || undefined}
          invalid={hasValidationError}
          errorId={errorBannerId}
          isLoading={keysQueryStatus?.isLoading}
          error={keysQueryStatus?.error}
          isFetching={keysQueryStatus?.isFetching}
          onRetry={keysQueryStatus?.onRetry}
          loadingLabel="Loading tokenization keys…"
          errorTitle="Could not load tokenization keys"
          fallbackContent={
            <TextInput
              id={controlId}
              data-testid={testId}
              aria-describedby={fallbackDescribedBy}
              required={required}
              aria-required={required || undefined}
              invalid={hasValidationError}
              disabled={!editable}
              value={value ?? ''}
              onChange={(e) => onChange(e.target.value || null)}
              placeholder={placeholder}
              className={
                compact
                  ? 'w-full rounded-md bg-white px-2 py-1.5 font-mono text-xs'
                  : 'w-full rounded-md px-2.5 py-1.5 font-mono text-xs'
              }
            />
          }
          disabled={!editable}
          value={value ?? ''}
          onChange={(e) => onChange(e.target.value || null)}
          className={
            compact
              ? 'w-full rounded-md bg-white px-2 py-1.5 font-mono text-xs'
              : 'w-full rounded-md px-2.5 py-1.5 font-mono text-xs'
          }
        >
          <option value="">{emptyOptionLabel}</option>
          {isUnregistered && <option value={trimmedValue}>{trimmedValue} (unregistered)</option>}
          {tokenizationKeys.map((k) => (
            <option key={k.id} value={k.name}>
              {compact ? k.name : `${k.name} (v${k.version})`}
            </option>
          ))}
        </QueryBackedSelect>
      ) : (
        <TextInput
          id={controlId}
          data-testid={testId}
          aria-describedby={describedBy}
          required={required}
          aria-required={required || undefined}
          invalid={hasValidationError}
          disabled={!editable}
          value={value ?? ''}
          onChange={(e) => onChange(e.target.value || null)}
          placeholder={placeholder}
          className={
            compact
              ? 'w-full rounded-md bg-white px-2 py-1.5 font-mono text-xs'
              : 'w-full rounded-md px-2.5 py-1.5 font-mono text-xs'
          }
        />
      )}
      {hasValidationError && <FieldError id={validationErrorId} error={error} compact={compact} />}
      {hasHint && (
        <p id={hintId} className={`text-[11px] text-slate-500 ${hintClassName ?? ''}`.trim()}>
          {hint}
        </p>
      )}
    </div>
  );
}

export interface TableColumnOption {
  name: string;
  dataType?: string;
  /** Configured policy action when present in table rules; omitted for hidden catalog columns. */
  action?: ColumnAction;
  /** Column classification label when known from policy rules or catalog metadata. */
  classification?: ClassificationLabel | null;
  /** Configured sequence_group when `action === 'event_timestamps'`. */
  sequence_group?: string | null;
  /** Configured sequence_order when `action === 'event_timestamps'`. */
  sequence_order?: number | null;
}

export interface LeafTransformParamsEditorProps {
  action: ColumnAction;
  params: TransformParams | null | undefined;
  editable: boolean;
  maxKeepLast: number;
  isLowerEnvPhiDirect?: boolean;
  /** Policy environment for environment-scoped guardrails (e.g. `event_timestamps` `partition_by`). */
  environment?: PolicyEnvironment;
  draftSourceKey: string;
  compact?: boolean;
  onChange: (nextParams: TransformParams | null) => void;
  /** Optional extra content rendered inside the `fake` and `continuous` sections (e.g., top-level link group controls). */
  extraLinkGroupContent?: ReactNode;
  /** Reports invalid live numeric drafts for `continuous` transforms (e.g. non-finite or unparseable values that are not yet committed to `params`). */
  onContinuousDraftErrorChange?: (error: string | null) => void;
  /** Reports invalid live bounds drafts for `integer_key` transforms (e.g. non-integer, inverted, or out-of-range values that are not yet committed to `params`). */
  onIntegerKeyDraftErrorChange?: (error: string | null) => void;
  /** Optional column logical type (e.g. `Int8`, `Int16`, `Int32`, `Int64`, `UInt8`) for native bounds validation and type hints. */
  columnLogicalType?: string | null;
  /** Optional ref populated with a flush callback that resolves & clears pending numeric drafts. */
  flushRef?: RefObject<(() => TransformParams | null) | null>;
  /** All columns in the current table (including hidden/catalog columns) for `consistent_with` and `partition_by` selection. */
  tableColumns?: readonly TableColumnOption[];
  /** Current column name being edited (excluded from cross-column reference options). */
  currentColumnName?: string;
  /** Live scrubbed partition cardinality summary from preview response when `categorical` has `partition_by`. */
  partitionSummary?: CategoricalPartitionPreviewSummary | null;
  /** Live scrubbed distribution summary from preview response when `action === 'continuous'`. */
  continuousSummary?: ContinuousDistributionPreviewSummary | null;
  /** Live scrubbed Differential Privacy suppression summary from preview response when `categorical` has `differential_privacy: true`. */
  dpSummary?: CategoricalDpPreviewSummary | null;
}

const MAX_SHIFT_DAYS = 3650;
const NOISE_MODE_OPTIONS = ['additive', 'multiplicative'] as const satisfies readonly NoiseMode[];

interface ConsistentWithSelectorProps {
  action:
    | 'character_scramble'
    | 'noise'
    | 'categorical'
    | 'continuous'
    | 'custom_categorical'
    | 'random_number'
    | 'random_boolean'
    | 'random_timestamp'
    | 'date_shift'
    | 'fake'
    | 'event_timestamps';
  value: string | null | undefined;
  tableColumns: readonly TableColumnOption[];
  currentColumnName?: string;
  editable: boolean;
  indented?: boolean;
  onChange: (nextRef: string | undefined) => void;
}

function ConsistentWithSelector({
  action,
  value,
  tableColumns,
  currentColumnName,
  editable,
  indented = true,
  onChange,
}: ConsistentWithSelectorProps) {
  const selectId = useId();
  const descriptionId = useId();
  const trimmedValue = value?.trim() ?? '';
  const options = tableColumns.filter((c) => c.name !== currentColumnName);
  const isUnknownRef = trimmedValue.length > 0 && !options.some((c) => c.name === trimmedValue);
  const isEntityKeyDefault = action === 'date_shift' || action === 'fake';
  const emptyOptionLabel = isEntityKeyDefault ? 'Table entity key (default)' : 'Self (this column)';

  const outputNoun =
    action === 'noise'
      ? 'deterministic noise'
      : action === 'continuous'
        ? 'deterministic continuous samples'
        : action === 'random_number'
          ? 'deterministic random numbers'
          : action === 'random_boolean'
            ? 'deterministic random booleans'
            : action === 'random_timestamp'
              ? 'deterministic random timestamps'
              : action === 'date_shift'
                ? 'deterministic date shift'
                : action === 'fake'
                  ? 'deterministic fake values'
                  : action === 'event_timestamps'
                    ? 'deterministic event timestamps'
                    : 'deterministic output';

  return (
    <div
      className={
        indented
          ? 'ml-3 pl-3.5 pr-3 py-2.5 rounded-lg bg-emerald-50/50 border border-emerald-200/80 space-y-1.5'
          : 'p-3 rounded-lg bg-emerald-50/40 border border-emerald-200/70 space-y-1.5'
      }
    >
      <div className="space-y-1">
        <label htmlFor={selectId} className="block text-xs font-medium text-slate-700">
          Consistent with
        </label>
        <Select
          id={selectId}
          aria-describedby={descriptionId}
          disabled={!editable}
          value={trimmedValue}
          onChange={(e) => onChange(e.target.value ? e.target.value : undefined)}
          className="w-full rounded-md bg-white px-2.5 py-1.5 font-mono text-xs"
        >
          <option value="">{emptyOptionLabel}</option>
          {isUnknownRef && <option value={trimmedValue}>{trimmedValue} (unknown column)</option>}
          {options.map((col) => (
            <option key={col.name} value={col.name}>
              {col.dataType ? `${col.name} (${col.dataType})` : col.name}
            </option>
          ))}
        </Select>
      </div>
      <p id={descriptionId} className="text-[11px] text-slate-600 leading-snug">
        {trimmedValue ? (
          <>
            Derives {outputNoun} from{' '}
            <code className="font-mono text-slate-800">{trimmedValue}</code> instead of{' '}
            {isEntityKeyDefault ? "the table's default entity key" : "this column's own value"}.
            Hidden columns are projected automatically.
          </>
        ) : isEntityKeyDefault ? (
          <>
            Uses the table&apos;s default entity key column. Choose another column in this table to
            override the consistency key.
          </>
        ) : (
          <>
            Derives {outputNoun} from this column&apos;s own value. Choose another column in this
            table to keep related rows consistent.
          </>
        )}
      </p>
    </div>
  );
}

type ConsistentWithAction = ConsistentWithSelectorProps['action'];
type ToggleConsistentAction = Exclude<ConsistentWithAction, 'date_shift' | 'fake'>;

interface ConsistentWithFieldProps {
  action: ConsistentWithAction;
  params: TransformParams | null | undefined;
  compact: boolean;
  tableColumns?: readonly TableColumnOption[];
  currentColumnName?: string;
  editable: boolean;
  indented?: boolean;
  collapseEmptyToNull?: boolean;
  extraParams?: Partial<TransformParams>;
  onChange: (nextParams: TransformParams | null) => void;
}

function ConsistentWithField({
  action,
  params,
  compact,
  tableColumns,
  currentColumnName,
  editable,
  indented = true,
  collapseEmptyToNull = false,
  extraParams,
  onChange,
}: ConsistentWithFieldProps) {
  if (compact || !tableColumns || tableColumns.length === 0) {
    return null;
  }

  return (
    <ConsistentWithSelector
      action={action}
      value={params?.consistent_with}
      tableColumns={tableColumns}
      currentColumnName={currentColumnName}
      editable={editable}
      indented={indented}
      onChange={(nextRef) => {
        const next: TransformParams = {
          ...params,
          ...extraParams,
          consistent_with: nextRef,
        };
        if (!nextRef) delete next.consistent_with;
        onChange(collapseEmptyToNull && Object.keys(next).length === 0 ? null : next);
      }}
    />
  );
}

interface ConsistentControlSectionProps {
  action: ToggleConsistentAction;
  params: TransformParams | null | undefined;
  compact: boolean;
  compactLabel: string;
  fullLabel: string;
  tableColumns?: readonly TableColumnOption[];
  currentColumnName?: string;
  editable: boolean;
  checkboxExtraParams?: Partial<TransformParams>;
  selectorExtraParams?: Partial<TransformParams>;
  onChange: (nextParams: TransformParams | null) => void;
}

function ConsistentControlSection({
  action,
  params,
  compact,
  compactLabel,
  fullLabel,
  tableColumns,
  currentColumnName,
  editable,
  checkboxExtraParams,
  selectorExtraParams,
  onChange,
}: ConsistentControlSectionProps) {
  const consistent = Boolean(params?.consistent);

  return (
    <>
      <label
        className={
          compact
            ? 'flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer'
            : 'flex items-start gap-2 pt-0.5 cursor-pointer'
        }
      >
        <Checkbox
          disabled={!editable}
          checked={consistent}
          onChange={(e) => {
            const nextChecked = e.target.checked;
            const next: TransformParams = {
              ...params,
              ...checkboxExtraParams,
              consistent: nextChecked,
            };
            if (!nextChecked) {
              delete next.consistent_with;
            }
            onChange(next);
          }}
          className={compact ? undefined : 'mt-0.5'}
        />
        <span className="text-xs text-slate-700 leading-snug">
          {compact ? compactLabel : fullLabel}
        </span>
      </label>
      {consistent && (
        <ConsistentWithField
          action={action}
          params={params}
          compact={compact}
          tableColumns={tableColumns}
          currentColumnName={currentColumnName}
          editable={editable}
          extraParams={selectorExtraParams}
          onChange={onChange}
        />
      )}
    </>
  );
}

interface PreserveNullsCheckboxProps {
  params: TransformParams | null | undefined;
  compact: boolean;
  editable: boolean;
  onChange: (nextParams: TransformParams | null) => void;
}

function PreserveNullsCheckbox({
  params,
  compact,
  editable,
  onChange,
}: PreserveNullsCheckboxProps) {
  const preserveNulls = params?.preserve_nulls !== false;

  return (
    <label
      className={
        compact
          ? 'flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer'
          : 'flex items-start gap-2 pt-0.5 cursor-pointer'
      }
    >
      <Checkbox
        disabled={!editable}
        checked={preserveNulls}
        onChange={(e) =>
          onChange({
            ...params,
            preserve_nulls: e.target.checked,
          })
        }
        className={compact ? undefined : 'mt-0.5'}
      />
      <span className="text-xs text-slate-700 leading-snug">Preserve NULL values</span>
    </label>
  );
}

interface FlushLeafTransformDraftsInput {
  action: ColumnAction;
  params: TransformParams | null | undefined;
  maxKeepLast: number;
  gModeKey: GeneralizeModeKey;
  cTypeKey: CastTypeKey;
  currentBucketWidth: number;
  currentDecimalPrecision: number;
  currentDecimalScale: number;
  currentFixedLen: number;
  fullDraftSourceKey: string;
  keepLastDraft: NumericDraft | null;
  maxDaysDraft: NumericDraft | null;
  bucketWidthDraft: NumericDraft | null;
  precisionDraft: NumericDraft | null;
  scaleDraft: NumericDraft | null;
  fixedLenDraft: NumericDraft | null;
  noiseScaleDraft: NumericDraft | null;
  noiseMinDraft: NumericDraft | null;
  noiseMaxDraft: NumericDraft | null;
  maxCategoriesDraft: NumericDraft | null;
  maxPartitionsDraft: NumericDraft | null;
  dpEpsilonDraft: NumericDraft | null;
  dpMinCategoryCountDraft: NumericDraft | null;
  continuousEpsilonDraft: NumericDraft | null;
  continuousMinPartitionSizeDraft: NumericDraft | null;
  continuousMinDraft: NumericDraft | null;
  continuousMaxDraft: NumericDraft | null;
  seqStartDraft: NumericDraft | null;
  seqStepDraft: NumericDraft | null;
  randMinDraft: NumericDraft | null;
  randMaxDraft: NumericDraft | null;
  randBoolPercentDraft: NumericDraft | null;
  randTsStartDraft: NumericDraft | null;
  randTsEndDraft: NumericDraft | null;
  sequenceGroupDraft: NumericDraft | null;
  sequenceOrderDraft: NumericDraft | null;
  intKeyMinDraft: NumericDraft | null;
  intKeyMaxDraft: NumericDraft | null;
  columnLogicalType?: string | null;
}

function clearOptionalParam<K extends keyof TransformParams>(
  current: TransformParams | null,
  key: K,
): TransformParams | null {
  const copy: TransformParams = { ...current };
  delete copy[key];
  return Object.keys(copy).length > 0 ? copy : null;
}

function computeFlushedLeafTransformParams({
  action,
  params,
  maxKeepLast,
  gModeKey,
  cTypeKey,
  currentBucketWidth,
  currentDecimalPrecision,
  currentDecimalScale,
  currentFixedLen,
  fullDraftSourceKey,
  keepLastDraft,
  maxDaysDraft,
  bucketWidthDraft,
  precisionDraft,
  scaleDraft,
  fixedLenDraft,
  noiseScaleDraft,
  noiseMinDraft,
  noiseMaxDraft,
  maxCategoriesDraft,
  maxPartitionsDraft,
  dpEpsilonDraft,
  dpMinCategoryCountDraft,
  continuousEpsilonDraft,
  continuousMinPartitionSizeDraft,
  continuousMinDraft,
  continuousMaxDraft,
  seqStartDraft,
  seqStepDraft,
  randMinDraft,
  randMaxDraft,
  randBoolPercentDraft,
  randTsStartDraft,
  randTsEndDraft,
  sequenceGroupDraft,
  sequenceOrderDraft,
  intKeyMinDraft,
  intKeyMaxDraft,
  columnLogicalType,
}: FlushLeafTransformDraftsInput): TransformParams | null {
  let nextParams: TransformParams | null = params ?? null;

  if (action === 'redact' && keepLastDraft && keepLastDraft.source === fullDraftSourceKey) {
    const parsed = parseIntegerDraft(keepLastDraft.value);
    if (parsed !== null) {
      const clamped = Math.min(maxKeepLast, Math.max(0, parsed));
      if (clamped !== params?.keep_last) {
        nextParams = { ...nextParams, keep_last: clamped };
      }
    }
  }

  if (action === 'date_shift' && maxDaysDraft && maxDaysDraft.source === fullDraftSourceKey) {
    const parsed = parseIntegerDraft(maxDaysDraft.value);
    if (parsed !== null) {
      const clamped = Math.min(MAX_SHIFT_DAYS, Math.max(1, parsed));
      if (clamped !== params?.max_days) {
        nextParams = { ...nextParams, max_days: clamped };
      }
    }
  }

  if (
    action === 'generalize' &&
    gModeKey === 'bucket' &&
    bucketWidthDraft &&
    bucketWidthDraft.source === fullDraftSourceKey
  ) {
    const parsed = parseIntegerDraft(bucketWidthDraft.value);
    if (parsed !== null) {
      const clamped = Math.max(2, parsed);
      if (clamped !== currentBucketWidth) {
        nextParams = { ...nextParams, mode: { bucket: clamped } };
      }
    }
  }

  if (action === 'cast' && cTypeKey === 'decimal') {
    let nextPrecision = currentDecimalPrecision;
    let nextScale = currentDecimalScale;
    let changed = false;

    if (precisionDraft && precisionDraft.source === fullDraftSourceKey) {
      const parsed = parseIntegerDraft(precisionDraft.value);
      if (parsed !== null) {
        const clamped = Math.min(38, Math.max(1, parsed));
        if (clamped !== nextPrecision) {
          nextPrecision = clamped;
          changed = true;
        }
      }
    }

    if (scaleDraft && scaleDraft.source === fullDraftSourceKey) {
      const parsed = parseIntegerDraft(scaleDraft.value);
      if (parsed !== null) {
        const clamped = Math.min(nextPrecision, Math.max(0, parsed));
        if (clamped !== nextScale) {
          nextScale = clamped;
          changed = true;
        }
      }
    }

    if (nextScale > nextPrecision) {
      nextScale = nextPrecision;
      changed = true;
    }

    if (changed) {
      nextParams = {
        ...nextParams,
        target_type: {
          decimal: {
            precision: nextPrecision,
            scale: nextScale,
          },
        },
      };
    }
  }

  if (
    action === 'cast' &&
    cTypeKey === 'fixed_size_binary' &&
    fixedLenDraft &&
    fixedLenDraft.source === fullDraftSourceKey
  ) {
    const parsed = parseIntegerDraft(fixedLenDraft.value);
    if (parsed !== null) {
      const clamped = Math.max(1, parsed);
      if (clamped !== currentFixedLen) {
        nextParams = { ...nextParams, target_type: { fixed_size_binary: clamped } };
      }
    }
  }

  if (action === 'noise') {
    if (noiseScaleDraft && noiseScaleDraft.source === fullDraftSourceKey) {
      const parsed = parseFiniteNumberDraft(noiseScaleDraft.value);
      if (parsed !== null && parsed > 0 && parsed !== params?.scale) {
        nextParams = { ...nextParams, scale: parsed };
      }
    }
    if (noiseMinDraft && noiseMinDraft.source === fullDraftSourceKey) {
      const trimmed = noiseMinDraft.value.trim();
      if (!trimmed) {
        nextParams = { ...nextParams, min: undefined };
      } else {
        const parsed = parseFiniteNumberDraft(trimmed);
        if (parsed !== null && parsed !== params?.min) {
          nextParams = { ...nextParams, min: parsed };
        }
      }
    }
    if (noiseMaxDraft && noiseMaxDraft.source === fullDraftSourceKey) {
      const trimmed = noiseMaxDraft.value.trim();
      if (!trimmed) {
        nextParams = { ...nextParams, max: undefined };
      } else {
        const parsed = parseFiniteNumberDraft(trimmed);
        if (parsed !== null && parsed !== params?.max) {
          nextParams = { ...nextParams, max: parsed };
        }
      }
    }
  }

  if (
    action === 'categorical' &&
    maxCategoriesDraft &&
    maxCategoriesDraft.source === fullDraftSourceKey
  ) {
    const trimmed = maxCategoriesDraft.value.trim();
    if (!trimmed) {
      nextParams = clearOptionalParam(nextParams, 'max_categories');
    } else {
      const parsed = parseIntegerDraft(trimmed);
      if (parsed !== null && parsed >= 1 && parsed <= 100000) {
        nextParams = { ...nextParams, max_categories: parsed };
      }
    }
  }

  if (action === 'sequential_integer') {
    if (seqStartDraft && seqStartDraft.source === fullDraftSourceKey) {
      const parsed = parseIntegerDraft(seqStartDraft.value);
      if (parsed !== null && parsed !== params?.start) {
        nextParams = { ...nextParams, start: parsed };
      }
    }
    if (seqStepDraft && seqStepDraft.source === fullDraftSourceKey) {
      const parsed = parseIntegerDraft(seqStepDraft.value);
      if (parsed !== null && parsed >= 1 && parsed !== params?.step) {
        nextParams = { ...nextParams, step: parsed };
      }
    }
  }

  if (action === 'random_number') {
    if (randMinDraft && randMinDraft.source === fullDraftSourceKey) {
      const parsed = parseFiniteNumberDraft(randMinDraft.value);
      if (parsed !== null && parsed !== params?.min) {
        nextParams = { ...nextParams, min: parsed };
      }
    }
    if (randMaxDraft && randMaxDraft.source === fullDraftSourceKey) {
      const parsed = parseFiniteNumberDraft(randMaxDraft.value);
      if (parsed !== null && parsed !== params?.max) {
        nextParams = { ...nextParams, max: parsed };
      }
    }
  }

  if (action === 'random_boolean') {
    if (randBoolPercentDraft && randBoolPercentDraft.source === fullDraftSourceKey) {
      const parsed = parseFiniteNumberDraft(randBoolPercentDraft.value);
      if (parsed !== null && parsed >= 0 && parsed <= 100 && parsed !== params?.percent_true) {
        nextParams = { ...nextParams, percent_true: parsed };
      }
    }
  }

  if (action === 'random_timestamp') {
    if (randTsStartDraft && randTsStartDraft.source === fullDraftSourceKey) {
      const trimmed = randTsStartDraft.value.trim();
      if (trimmed.length > 0 && trimmed !== params?.start_timestamp) {
        nextParams = { ...nextParams, start_timestamp: trimmed };
      }
    }
    if (randTsEndDraft && randTsEndDraft.source === fullDraftSourceKey) {
      const trimmed = randTsEndDraft.value.trim();
      if (trimmed.length > 0 && trimmed !== params?.end_timestamp) {
        nextParams = { ...nextParams, end_timestamp: trimmed };
      }
    }
  }

  if (
    (action === 'categorical' || action === 'continuous' || action === 'event_timestamps') &&
    maxPartitionsDraft &&
    maxPartitionsDraft.source === fullDraftSourceKey
  ) {
    const trimmed = maxPartitionsDraft.value.trim();
    if (!trimmed) {
      nextParams = clearOptionalParam(nextParams, 'max_partitions');
    } else {
      const { parsed, error } = validateMaxPartitionsDraft(trimmed);
      if (parsed !== null && error === null) {
        nextParams = { ...nextParams, max_partitions: parsed };
      }
    }
  }

  if (action === 'event_timestamps') {
    if (sequenceGroupDraft && sequenceGroupDraft.source === fullDraftSourceKey) {
      const trimmed = sequenceGroupDraft.value.trim();
      if (!trimmed) {
        nextParams = clearOptionalParam(nextParams, 'sequence_group');
      } else if (validateSequenceGroupName(trimmed) === null) {
        nextParams = { ...nextParams, sequence_group: trimmed };
      }
    }
    if (sequenceOrderDraft && sequenceOrderDraft.source === fullDraftSourceKey) {
      const trimmed = sequenceOrderDraft.value.trim();
      if (!trimmed) {
        nextParams = clearOptionalParam(nextParams, 'sequence_order');
      } else {
        const parsed = parseIntegerDraft(trimmed);
        if (parsed !== null && parsed >= 1 && parsed <= 65535) {
          nextParams = { ...nextParams, sequence_order: parsed };
        }
      }
    }
  }

  if (
    action === 'categorical' &&
    dpEpsilonDraft &&
    dpEpsilonDraft.source === fullDraftSourceKey &&
    nextParams?.differential_privacy === true
  ) {
    const trimmed = dpEpsilonDraft.value.trim();
    if (!trimmed) {
      nextParams = clearOptionalParam(nextParams, 'dp_epsilon');
    } else {
      const parsed = Number(trimmed);
      if (
        Number.isFinite(parsed) &&
        parsed >= MIN_CATEGORICAL_DP_EPSILON &&
        parsed <= MAX_CATEGORICAL_DP_EPSILON
      ) {
        nextParams = { ...nextParams, dp_epsilon: parsed };
      }
    }
  }

  if (
    action === 'categorical' &&
    dpMinCategoryCountDraft &&
    dpMinCategoryCountDraft.source === fullDraftSourceKey &&
    nextParams?.differential_privacy === true
  ) {
    const trimmed = dpMinCategoryCountDraft.value.trim();
    if (!trimmed) {
      nextParams = clearOptionalParam(nextParams, 'dp_min_category_count');
    } else {
      const parsed = parseIntegerDraft(trimmed);
      if (
        parsed !== null &&
        parsed >= MIN_CATEGORICAL_DP_MIN_CATEGORY_COUNT &&
        parsed <= MAX_CATEGORICAL_DP_MIN_CATEGORY_COUNT
      ) {
        nextParams = { ...nextParams, dp_min_category_count: parsed };
      }
    }
  }

  if (action === 'continuous') {
    if (
      continuousEpsilonDraft &&
      continuousEpsilonDraft.source === fullDraftSourceKey &&
      nextParams?.differential_privacy === true
    ) {
      const trimmed = continuousEpsilonDraft.value.trim();
      if (!trimmed) {
        nextParams = clearOptionalParam(nextParams, 'epsilon');
      } else {
        const parsed = parseFiniteNumberDraft(trimmed);
        if (parsed !== null && parsed !== params?.epsilon) {
          nextParams = { ...nextParams, epsilon: parsed };
        }
      }
    }
    if (
      continuousMinPartitionSizeDraft &&
      continuousMinPartitionSizeDraft.source === fullDraftSourceKey &&
      nextParams?.differential_privacy === true
    ) {
      const trimmed = continuousMinPartitionSizeDraft.value.trim();
      if (!trimmed) {
        nextParams = clearOptionalParam(nextParams, 'min_partition_size');
      } else {
        const parsed = parseFiniteNumberDraft(trimmed);
        if (parsed !== null && parsed !== params?.min_partition_size) {
          nextParams = { ...nextParams, min_partition_size: parsed };
        }
      }
    }
    if (continuousMinDraft && continuousMinDraft.source === fullDraftSourceKey) {
      const trimmed = continuousMinDraft.value.trim();
      if (!trimmed) {
        nextParams = clearOptionalParam(nextParams, 'min');
      } else {
        const parsed = parseFiniteNumberDraft(trimmed);
        if (parsed !== null && parsed !== params?.min) {
          nextParams = { ...nextParams, min: parsed };
        }
      }
    }
    if (continuousMaxDraft && continuousMaxDraft.source === fullDraftSourceKey) {
      const trimmed = continuousMaxDraft.value.trim();
      if (!trimmed) {
        nextParams = clearOptionalParam(nextParams, 'max');
      } else {
        const parsed = parseFiniteNumberDraft(trimmed);
        if (parsed !== null && parsed !== params?.max) {
          nextParams = { ...nextParams, max: parsed };
        }
      }
    }
  }

  if (action === 'integer_key') {
    const hasMinDraft = Boolean(intKeyMinDraft && intKeyMinDraft.source === fullDraftSourceKey);
    const hasMaxDraft = Boolean(intKeyMaxDraft && intKeyMaxDraft.source === fullDraftSourceKey);
    if (hasMinDraft || hasMaxDraft) {
      const minDraft = hasMinDraft
        ? intKeyMinDraft!.value
        : params?.min_int !== undefined && params?.min_int !== null
          ? String(params.min_int)
          : '';
      const maxDraft = hasMaxDraft
        ? intKeyMaxDraft!.value
        : params?.max_int !== undefined && params?.max_int !== null
          ? String(params.max_int)
          : '';
      const validation = validateIntegerKeyBounds({
        minDraft,
        maxDraft,
        columnLogicalType,
      });
      const minSafe = BigInt(Number.MIN_SAFE_INTEGER);
      const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
      const minOutOfSafeRange =
        validation.parsedMin !== null &&
        (validation.parsedMin < minSafe || validation.parsedMin > maxSafe);
      const maxOutOfSafeRange =
        validation.parsedMax !== null &&
        (validation.parsedMax < minSafe || validation.parsedMax > maxSafe);
      if (validation.error === null && !minOutOfSafeRange && !maxOutOfSafeRange) {
        const nextMin = validation.parsedMin !== null ? Number(validation.parsedMin) : undefined;
        const nextMax = validation.parsedMax !== null ? Number(validation.parsedMax) : undefined;
        const copy: TransformParams = { ...nextParams };
        if (nextMin === undefined) {
          delete copy.min_int;
        } else {
          copy.min_int = nextMin;
        }
        if (nextMax === undefined) {
          delete copy.max_int;
        } else {
          copy.max_int = nextMax;
        }
        nextParams = Object.keys(copy).length > 0 ? copy : null;
      }
    }
  }

  return nextParams;
}

export function LeafTransformParamsEditor({
  action,
  params,
  editable,
  maxKeepLast,
  isLowerEnvPhiDirect = false,
  environment,
  draftSourceKey,
  compact = false,
  onChange,
  extraLinkGroupContent,
  onContinuousDraftErrorChange,
  onIntegerKeyDraftErrorChange,
  columnLogicalType,
  flushRef,
  tableColumns = [],
  currentColumnName,
  partitionSummary = null,
  continuousSummary = null,
  dpSummary = null,
}: LeafTransformParamsEditorProps) {
  const [keepLastDraft, setKeepLastDraft] = useState<NumericDraft | null>(null);
  const [maxDaysDraft, setMaxDaysDraft] = useState<NumericDraft | null>(null);
  const [bucketWidthDraft, setBucketWidthDraft] = useState<NumericDraft | null>(null);
  const [precisionDraft, setPrecisionDraft] = useState<NumericDraft | null>(null);
  const [scaleDraft, setScaleDraft] = useState<NumericDraft | null>(null);
  const [fixedLenDraft, setFixedLenDraft] = useState<NumericDraft | null>(null);
  const [noiseScaleDraft, setNoiseScaleDraft] = useState<NumericDraft | null>(null);
  const [noiseMinDraft, setNoiseMinDraft] = useState<NumericDraft | null>(null);
  const [noiseMaxDraft, setNoiseMaxDraft] = useState<NumericDraft | null>(null);
  const [maxCategoriesDraft, setMaxCategoriesDraft] = useState<NumericDraft | null>(null);
  const [maxPartitionsDraft, setMaxPartitionsDraft] = useState<NumericDraft | null>(null);
  const [continuousEpsilonDraft, setContinuousEpsilonDraft] = useState<NumericDraft | null>(null);
  const [continuousMinPartitionSizeDraft, setContinuousMinPartitionSizeDraft] =
    useState<NumericDraft | null>(null);
  const [continuousMinDraft, setContinuousMinDraft] = useState<NumericDraft | null>(null);
  const [continuousMaxDraft, setContinuousMaxDraft] = useState<NumericDraft | null>(null);
  const [dpEpsilonDraft, setDpEpsilonDraft] = useState<NumericDraft | null>(null);
  const [dpMinCategoryCountDraft, setDpMinCategoryCountDraft] = useState<NumericDraft | null>(null);
  const [categoryWeightDrafts, setCategoryWeightDrafts] = useState<IndexedDraftMap | null>(null);
  const [seqStartDraft, setSeqStartDraft] = useState<NumericDraft | null>(null);
  const [seqStepDraft, setSeqStepDraft] = useState<NumericDraft | null>(null);
  const [randMinDraft, setRandMinDraft] = useState<NumericDraft | null>(null);
  const [randMaxDraft, setRandMaxDraft] = useState<NumericDraft | null>(null);
  const [randBoolPercentDraft, setRandBoolPercentDraft] = useState<NumericDraft | null>(null);
  const [randTsStartDraft, setRandTsStartDraft] = useState<NumericDraft | null>(null);
  const [randTsEndDraft, setRandTsEndDraft] = useState<NumericDraft | null>(null);
  const [sequenceGroupDraft, setSequenceGroupDraft] = useState<NumericDraft | null>(null);
  const [sequenceOrderDraft, setSequenceOrderDraft] = useState<NumericDraft | null>(null);
  const [intKeyMinDraft, setIntKeyMinDraft] = useState<NumericDraft | null>(null);
  const [intKeyMaxDraft, setIntKeyMaxDraft] = useState<NumericDraft | null>(null);
  const [emailDomainDraft, setEmailDomainDraft] = useState<NumericDraft | null>(null);
  const editorIdPrefix = useId();
  const emailDomainInputId = useId();
  const noiseModeLabelId = useId();
  const noiseBoundsErrorId = useId();
  const seqErrorId = useId();
  const randBoundsErrorId = useId();
  const intKeyBoundsErrorId = useId();
  const randBoolPercentErrorId = useId();
  const randBoolSliderId = useId();
  const randBoolInputId = useId();
  const randTsBoundsErrorId = useId();
  const noiseModeRadioRefs = useRef<Map<NoiseMode, HTMLButtonElement>>(new Map());
  const firstCategoryValueInputRef = useRef<HTMLInputElement | null>(null);
  const addCategoryValueBtnRef = useRef<HTMLButtonElement | null>(null);
  const intKeyMinInputRef = useRef<HTMLInputElement | null>(null);

  const customCategoryEntries: CustomCategoryValue[] =
    action === 'custom_categorical' && Array.isArray(params?.values) ? params.values : [];
  const { armRemovalFocus: armCategoryRemovalFocus, getItemRef: getCategoryRemoveBtnRef } =
    useListRemovalFocus({
      itemCount: customCategoryEntries.length,
      fallbackRef: firstCategoryValueInputRef,
      fallbackRefs: [addCategoryValueBtnRef],
    });
  const selectedPartitionBy =
    (action === 'categorical' || action === 'continuous' || action === 'event_timestamps') &&
    Array.isArray(params?.partition_by)
      ? params.partition_by.map((col) => col.trim()).filter((col) => col.length > 0)
      : [];
  const armLoadDefaultsFocusRestore = useDismissFocusRestore({
    isVisible: action === 'custom_categorical' && customCategoryEntries.length === 0,
    returnFocusRef: firstCategoryValueInputRef,
    fallbackRef: addCategoryValueBtnRef,
  });

  const gModeKey = generalizeModeKey(params?.mode);
  const cTypeKey = castTypeKey(params?.target_type);
  const currentBucketWidth =
    params?.mode && typeof params.mode === 'object' && 'bucket' in params.mode
      ? params.mode.bucket
      : 10;
  const currentDecimal =
    params?.target_type && typeof params.target_type === 'object' && 'decimal' in params.target_type
      ? params.target_type.decimal
      : { precision: 18, scale: 2 };
  const currentFixedLen =
    params?.target_type &&
    typeof params.target_type === 'object' &&
    'fixed_size_binary' in params.target_type
      ? params.target_type.fixed_size_binary
      : 16;

  const fullDraftSourceKey = `${draftSourceKey}:${action}:${gModeKey}:${cTypeKey}`;

  const displayedKeepLast =
    keepLastDraft && keepLastDraft.source === fullDraftSourceKey
      ? keepLastDraft.value
      : params?.keep_last !== undefined && params?.keep_last !== null
        ? String(params.keep_last)
        : '';
  const displayedMaxDays =
    maxDaysDraft && maxDaysDraft.source === fullDraftSourceKey
      ? maxDaysDraft.value
      : params?.max_days !== undefined && params?.max_days !== null
        ? String(params.max_days)
        : '';
  const displayedBucketWidth =
    bucketWidthDraft && bucketWidthDraft.source === fullDraftSourceKey
      ? bucketWidthDraft.value
      : String(currentBucketWidth);
  const displayedPrecision =
    precisionDraft && precisionDraft.source === fullDraftSourceKey
      ? precisionDraft.value
      : String(currentDecimal.precision);
  const displayedScale =
    scaleDraft && scaleDraft.source === fullDraftSourceKey
      ? scaleDraft.value
      : String(currentDecimal.scale);
  const displayedFixedLen =
    fixedLenDraft && fixedLenDraft.source === fullDraftSourceKey
      ? fixedLenDraft.value
      : String(currentFixedLen);
  const displayedNoiseScale =
    noiseScaleDraft && noiseScaleDraft.source === fullDraftSourceKey
      ? noiseScaleDraft.value
      : params?.scale !== undefined && params?.scale !== null
        ? String(params.scale)
        : '';
  const displayedNoiseMin =
    noiseMinDraft && noiseMinDraft.source === fullDraftSourceKey
      ? noiseMinDraft.value
      : params?.min !== undefined && params?.min !== null
        ? String(params.min)
        : '';
  const displayedNoiseMax =
    noiseMaxDraft && noiseMaxDraft.source === fullDraftSourceKey
      ? noiseMaxDraft.value
      : params?.max !== undefined && params?.max !== null
        ? String(params.max)
        : '';
  const displayedMaxCategories =
    maxCategoriesDraft && maxCategoriesDraft.source === fullDraftSourceKey
      ? maxCategoriesDraft.value
      : params?.max_categories !== undefined && params?.max_categories !== null
        ? String(params.max_categories)
        : '';
  const displayedMaxPartitions =
    maxPartitionsDraft && maxPartitionsDraft.source === fullDraftSourceKey
      ? maxPartitionsDraft.value
      : params?.max_partitions !== undefined && params?.max_partitions !== null
        ? String(params.max_partitions)
        : '';
  const displayedContinuousEpsilon =
    continuousEpsilonDraft && continuousEpsilonDraft.source === fullDraftSourceKey
      ? continuousEpsilonDraft.value
      : params?.epsilon !== undefined && params?.epsilon !== null
        ? String(params.epsilon)
        : '';
  const displayedContinuousMinPartitionSize =
    continuousMinPartitionSizeDraft && continuousMinPartitionSizeDraft.source === fullDraftSourceKey
      ? continuousMinPartitionSizeDraft.value
      : params?.min_partition_size !== undefined && params?.min_partition_size !== null
        ? String(params.min_partition_size)
        : '';
  const displayedContinuousMin =
    continuousMinDraft && continuousMinDraft.source === fullDraftSourceKey
      ? continuousMinDraft.value
      : params?.min !== undefined && params?.min !== null
        ? String(params.min)
        : '';
  const displayedContinuousMax =
    continuousMaxDraft && continuousMaxDraft.source === fullDraftSourceKey
      ? continuousMaxDraft.value
      : params?.max !== undefined && params?.max !== null
        ? String(params.max)
        : '';
  const continuousLiveDraftError = (() => {
    if (action !== 'continuous') return null;
    const dpEnabled = Boolean(params?.differential_privacy);
    const trimmedEpsilon = displayedContinuousEpsilon.trim();
    if (dpEnabled && trimmedEpsilon !== '' && parseFiniteNumberDraft(trimmedEpsilon) === null) {
      return `Epsilon must be a finite number between ${MIN_CONTINUOUS_DP_EPSILON} and ${MAX_CONTINUOUS_DP_EPSILON}.`;
    }
    const trimmedMinPart = displayedContinuousMinPartitionSize.trim();
    if (dpEnabled && trimmedMinPart !== '' && parseIntegerDraft(trimmedMinPart) === null) {
      return `Min partition size must be a whole number between ${MIN_CONTINUOUS_DP_MIN_PARTITION_SIZE} and ${MAX_CONTINUOUS_DP_MIN_PARTITION_SIZE}.`;
    }
    const trimmedMin = displayedContinuousMin.trim();
    if (trimmedMin !== '' && parseFiniteNumberDraft(trimmedMin) === null) {
      return 'Min bound must be a finite number.';
    }
    const trimmedMax = displayedContinuousMax.trim();
    if (trimmedMax !== '' && parseFiniteNumberDraft(trimmedMax) === null) {
      return 'Max bound must be a finite number.';
    }
    return null;
  })();
  useEffect(() => {
    onContinuousDraftErrorChange?.(continuousLiveDraftError);
  }, [onContinuousDraftErrorChange, continuousLiveDraftError]);
  useEffect(() => {
    return () => {
      onContinuousDraftErrorChange?.(null);
    };
  }, [onContinuousDraftErrorChange]);
  const displayedDpEpsilon =
    dpEpsilonDraft && dpEpsilonDraft.source === fullDraftSourceKey
      ? dpEpsilonDraft.value
      : params?.dp_epsilon !== undefined && params?.dp_epsilon !== null
        ? String(params.dp_epsilon)
        : '';
  const displayedDpMinCategoryCount =
    dpMinCategoryCountDraft && dpMinCategoryCountDraft.source === fullDraftSourceKey
      ? dpMinCategoryCountDraft.value
      : params?.dp_min_category_count !== undefined && params?.dp_min_category_count !== null
        ? String(params.dp_min_category_count)
        : '';
  const activeCategoryWeightDrafts =
    categoryWeightDrafts && categoryWeightDrafts.source === fullDraftSourceKey
      ? categoryWeightDrafts.values
      : null;
  const displayedSeqStart =
    seqStartDraft && seqStartDraft.source === fullDraftSourceKey
      ? seqStartDraft.value
      : params?.start !== undefined && params?.start !== null
        ? String(params.start)
        : '0';
  const displayedSeqStep =
    seqStepDraft && seqStepDraft.source === fullDraftSourceKey
      ? seqStepDraft.value
      : params?.step !== undefined && params?.step !== null
        ? String(params.step)
        : '1';
  const displayedRandMin =
    randMinDraft && randMinDraft.source === fullDraftSourceKey
      ? randMinDraft.value
      : params?.min !== undefined && params?.min !== null
        ? String(params.min)
        : '';
  const displayedRandBoolPercent =
    randBoolPercentDraft && randBoolPercentDraft.source === fullDraftSourceKey
      ? randBoolPercentDraft.value
      : params?.percent_true !== undefined && params?.percent_true !== null
        ? String(params.percent_true)
        : '50';
  const displayedRandMax =
    randMaxDraft && randMaxDraft.source === fullDraftSourceKey
      ? randMaxDraft.value
      : params?.max !== undefined && params?.max !== null
        ? String(params.max)
        : '';
  const displayedIntKeyMin =
    intKeyMinDraft && intKeyMinDraft.source === fullDraftSourceKey
      ? intKeyMinDraft.value
      : params?.min_int !== undefined && params?.min_int !== null
        ? String(params.min_int)
        : '';
  const displayedIntKeyMax =
    intKeyMaxDraft && intKeyMaxDraft.source === fullDraftSourceKey
      ? intKeyMaxDraft.value
      : params?.max_int !== undefined && params?.max_int !== null
        ? String(params.max_int)
        : '';
  const resolvedColumnLogicalType =
    columnLogicalType !== undefined
      ? columnLogicalType
      : (tableColumns.find((col) => col.name === currentColumnName)?.dataType ?? null);
  const intKeyValidation =
    action === 'integer_key'
      ? validateIntegerKeyBounds({
          minDraft: displayedIntKeyMin,
          maxDraft: displayedIntKeyMax,
          columnLogicalType: resolvedColumnLogicalType,
        })
      : null;
  const intKeySafeRangeError = (() => {
    if (!intKeyValidation) return null;
    const minSafe = BigInt(Number.MIN_SAFE_INTEGER);
    const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
    if (
      intKeyValidation.parsedMin !== null &&
      (intKeyValidation.parsedMin < minSafe || intKeyValidation.parsedMin > maxSafe)
    ) {
      return `Minimum value (${intKeyValidation.parsedMin.toString()}) exceeds the safe JSON integer range [${minSafe.toString()}, ${maxSafe.toString()}].`;
    }
    if (
      intKeyValidation.parsedMax !== null &&
      (intKeyValidation.parsedMax < minSafe || intKeyValidation.parsedMax > maxSafe)
    ) {
      return `Maximum value (${intKeyValidation.parsedMax.toString()}) exceeds the safe JSON integer range [${minSafe.toString()}, ${maxSafe.toString()}].`;
    }
    return null;
  })();
  const integerKeyLiveDraftError = intKeyValidation?.error ?? intKeySafeRangeError;
  useEffect(() => {
    onIntegerKeyDraftErrorChange?.(integerKeyLiveDraftError);
  }, [onIntegerKeyDraftErrorChange, integerKeyLiveDraftError]);
  useEffect(() => {
    return () => {
      onIntegerKeyDraftErrorChange?.(null);
    };
  }, [onIntegerKeyDraftErrorChange]);
  const hasAnyIntKeyBounds =
    displayedIntKeyMin.trim() !== '' ||
    displayedIntKeyMax.trim() !== '' ||
    params?.min_int !== undefined ||
    params?.max_int !== undefined;
  const armIntKeyResetFocusRestore = useDismissFocusRestore({
    isVisible: action === 'integer_key' && editable && hasAnyIntKeyBounds,
    returnFocusRef: intKeyMinInputRef,
  });
  const displayedRandTsStart =
    randTsStartDraft && randTsStartDraft.source === fullDraftSourceKey
      ? randTsStartDraft.value
      : (params?.start_timestamp ?? '');
  const displayedRandTsEnd =
    randTsEndDraft && randTsEndDraft.source === fullDraftSourceKey
      ? randTsEndDraft.value
      : (params?.end_timestamp ?? '');
  const displayedSequenceGroup =
    sequenceGroupDraft && sequenceGroupDraft.source === fullDraftSourceKey
      ? sequenceGroupDraft.value
      : (params?.sequence_group ?? '');
  const displayedSequenceOrder =
    sequenceOrderDraft && sequenceOrderDraft.source === fullDraftSourceKey
      ? sequenceOrderDraft.value
      : params?.sequence_order !== undefined && params?.sequence_order !== null
        ? String(params.sequence_order)
        : '';

  useEffect(() => {
    if (!flushRef) return;
    flushRef.current = () => {
      const nextParams = computeFlushedLeafTransformParams({
        action,
        params,
        maxKeepLast,
        gModeKey,
        cTypeKey,
        currentBucketWidth,
        currentDecimalPrecision: currentDecimal.precision,
        currentDecimalScale: currentDecimal.scale,
        currentFixedLen,
        fullDraftSourceKey,
        keepLastDraft,
        maxDaysDraft,
        bucketWidthDraft,
        precisionDraft,
        scaleDraft,
        fixedLenDraft,
        noiseScaleDraft,
        noiseMinDraft,
        noiseMaxDraft,
        maxCategoriesDraft,
        maxPartitionsDraft,
        dpEpsilonDraft,
        dpMinCategoryCountDraft,
        continuousEpsilonDraft,
        continuousMinPartitionSizeDraft,
        continuousMinDraft,
        continuousMaxDraft,
        seqStartDraft,
        seqStepDraft,
        randMinDraft,
        randMaxDraft,
        randBoolPercentDraft,
        randTsStartDraft,
        randTsEndDraft,
        sequenceGroupDraft,
        sequenceOrderDraft,
        intKeyMinDraft,
        intKeyMaxDraft,
        columnLogicalType: resolvedColumnLogicalType,
      });

      setKeepLastDraft(null);
      setMaxDaysDraft(null);
      setBucketWidthDraft(null);
      setPrecisionDraft(null);
      setScaleDraft(null);
      setFixedLenDraft(null);
      setNoiseScaleDraft(null);
      setNoiseMinDraft(null);
      setNoiseMaxDraft(null);
      setMaxCategoriesDraft(null);
      setMaxPartitionsDraft(null);
      setContinuousEpsilonDraft(null);
      setContinuousMinPartitionSizeDraft(null);
      setContinuousMinDraft(null);
      setContinuousMaxDraft(null);
      setDpEpsilonDraft(null);
      setDpMinCategoryCountDraft(null);
      setCategoryWeightDrafts(null);
      setSeqStartDraft(null);
      setSeqStepDraft(null);
      setRandMinDraft(null);
      setRandMaxDraft(null);
      setRandTsStartDraft(null);
      setRandTsEndDraft(null);
      setSequenceGroupDraft(null);
      setSequenceOrderDraft(null);
      if (integerKeyLiveDraftError === null) {
        setIntKeyMinDraft(null);
        setIntKeyMaxDraft(null);
      }

      return nextParams;
    };
    return () => {
      flushRef.current = null;
    };
  }, [
    flushRef,
    action,
    params,
    maxKeepLast,
    gModeKey,
    cTypeKey,
    currentBucketWidth,
    currentDecimal.precision,
    currentDecimal.scale,
    currentFixedLen,
    fullDraftSourceKey,
    keepLastDraft,
    maxDaysDraft,
    bucketWidthDraft,
    precisionDraft,
    scaleDraft,
    fixedLenDraft,
    noiseScaleDraft,
    noiseMinDraft,
    noiseMaxDraft,
    maxCategoriesDraft,
    seqStartDraft,
    seqStepDraft,
    randMinDraft,
    randMaxDraft,
    randBoolPercentDraft,
    randTsStartDraft,
    randTsEndDraft,
    maxPartitionsDraft,
    continuousEpsilonDraft,
    continuousMinPartitionSizeDraft,
    continuousMinDraft,
    continuousMaxDraft,
    sequenceGroupDraft,
    sequenceOrderDraft,
    intKeyMinDraft,
    intKeyMaxDraft,
    resolvedColumnLogicalType,
    integerKeyLiveDraftError,
    dpEpsilonDraft,
    dpMinCategoryCountDraft,
  ]);

  const inputClass = compact
    ? 'mt-1 w-full rounded-md bg-white px-2 py-1 text-xs'
    : 'mt-1 w-full rounded-md px-2.5 py-1.5 text-xs';
  const selectClass = compact
    ? 'mt-1 w-full rounded-md bg-white px-2 py-1.5 text-xs'
    : 'mt-1 w-full rounded-md px-2.5 py-1.5 text-xs';
  const labelClass = compact
    ? 'block text-[11px] font-medium text-slate-700'
    : 'block text-xs font-medium text-slate-700';

  const showPartitionControls = tableColumns.length > 0 || selectedPartitionBy.length > 0;
  const handleAddPartitionColumn = (colName: string) => {
    const next = addPartitionColumnParams(params, selectedPartitionBy, colName);
    if (next) {
      onChange(next);
    }
  };
  const handleRemovePartitionColumn = (colName: string) => {
    onChange(removePartitionColumnParams(params, selectedPartitionBy, colName));
  };
  const handleMaxPartitionsDraftChange = (raw: string) => {
    setMaxPartitionsDraft({ source: fullDraftSourceKey, value: raw });
  };
  const handleMaxPartitionsDraftClear = () => {
    setMaxPartitionsDraft(null);
  };
  const handleMaxPartitionsCommit = (nextMaxPartitions: number | null) => {
    onChange(updateMaxPartitionsParams(params, nextMaxPartitions));
  };

  if (action === 'redact') {
    const maskCharInput = (extraProps?: Partial<ComponentProps<typeof TextInput>>) => (
      <TextInput
        {...extraProps}
        disabled={!editable}
        maxLength={1}
        value={params?.mask_char ?? ''}
        onChange={(e) =>
          onChange({
            ...params,
            mask_char: e.target.value || undefined,
          })
        }
        placeholder="*"
        className={`${inputClass} font-mono`}
      />
    );

    const keepLastInput = (extraProps?: Partial<ComponentProps<typeof TextInput>>) => (
      <TextInput
        {...extraProps}
        disabled={!editable}
        type="number"
        min={0}
        max={maxKeepLast}
        placeholder="4"
        value={displayedKeepLast}
        onChange={(e) => {
          const raw = e.target.value;
          setKeepLastDraft({ source: fullDraftSourceKey, value: raw });
          const trimmed = raw.trim();
          if (!/^\d+$/.test(trimmed)) return;
          const parsed = Number.parseInt(trimmed, 10);
          if (parsed >= 0 && parsed <= maxKeepLast && parsed !== params?.keep_last) {
            onChange({
              ...params,
              keep_last: parsed,
            });
          }
        }}
        onBlur={() => {
          const parsed = parseIntegerDraft(displayedKeepLast);
          setKeepLastDraft(null);
          if (parsed === null) return;
          const clamped = Math.min(maxKeepLast, Math.max(0, parsed));
          if (clamped !== params?.keep_last) {
            onChange({
              ...params,
              keep_last: clamped,
            });
          }
        }}
        className={inputClass}
      />
    );

    if (compact) {
      return (
        <div className="grid grid-cols-2 gap-2">
          <label className={labelClass}>
            Mask char
            {maskCharInput()}
          </label>
          <label className={labelClass}>
            Keep last (0–{maxKeepLast}){keepLastInput()}
          </label>
        </div>
      );
    }

    return (
      <div className="space-y-3">
        <FormField
          label="Mask character"
          hint="Single non-whitespace character"
          className="space-y-1"
        >
          {(controlProps) => maskCharInput(controlProps)}
        </FormField>
        <FormField
          label="Keep last characters"
          hint={
            isLowerEnvPhiDirect
              ? '0–4 characters allowed for PHI in lower-env'
              : '0–8 trailing characters preserved'
          }
          className="space-y-1"
        >
          {(controlProps) => keepLastInput(controlProps)}
        </FormField>
      </div>
    );
  }

  if (action === 'tokenize') {
    return (
      <label
        className={
          compact
            ? 'flex items-center gap-2 text-xs text-slate-700 cursor-pointer'
            : 'flex items-start gap-2 pt-1 cursor-pointer'
        }
      >
        <Checkbox
          disabled={!editable}
          checked={Boolean(params?.format_preserving)}
          onChange={(e) =>
            onChange({
              format_preserving: e.target.checked,
            })
          }
          className={compact ? undefined : 'mt-0.5'}
        />
        <span className="text-xs text-slate-700 leading-snug">
          {compact ? 'Format-preserving (FPE)' : 'Format-preserving (Feistel FPE)'}
        </span>
      </label>
    );
  }

  if (action === 'integer_key') {
    const intKeyError = integerKeyLiveDraftError;
    const intKeyColumnTypeWarning = intKeyValidation?.columnTypeWarning ?? null;
    const intKeyNativeRange = intKeyValidation?.nativeRange ?? null;

    const commitIntKeyDraftsIfValid = (nextMinDraft: string, nextMaxDraft: string) => {
      const nextValidation = validateIntegerKeyBounds({
        minDraft: nextMinDraft,
        maxDraft: nextMaxDraft,
        columnLogicalType: resolvedColumnLogicalType,
      });
      if (nextValidation.error !== null) {
        return false;
      }
      const minSafe = BigInt(Number.MIN_SAFE_INTEGER);
      const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
      if (
        (nextValidation.parsedMin !== null &&
          (nextValidation.parsedMin < minSafe || nextValidation.parsedMin > maxSafe)) ||
        (nextValidation.parsedMax !== null &&
          (nextValidation.parsedMax < minSafe || nextValidation.parsedMax > maxSafe))
      ) {
        return false;
      }
      const nextMinVal =
        nextValidation.parsedMin !== null ? Number(nextValidation.parsedMin) : undefined;
      const nextMaxVal =
        nextValidation.parsedMax !== null ? Number(nextValidation.parsedMax) : undefined;
      const next: TransformParams = {};
      if (nextMinVal !== undefined) {
        next.min_int = nextMinVal;
      }
      if (nextMaxVal !== undefined) {
        next.max_int = nextMaxVal;
      }
      onChange(Object.keys(next).length > 0 ? next : null);
      return true;
    };

    return (
      <div className={compact ? 'space-y-2' : 'space-y-3'}>
        {intKeyColumnTypeWarning && (
          <div
            role="alert"
            data-testid="integer-key-column-type-warning"
            className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-2 text-xs text-amber-900"
          >
            <TriangleExclamationPoint
              className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
              aria-hidden="true"
            />
            <span>{intKeyColumnTypeWarning}</span>
          </div>
        )}
        <div>
          <div
            className={compact ? 'grid grid-cols-2 gap-2' : 'grid grid-cols-1 gap-3 sm:grid-cols-2'}
          >
            <label className={labelClass}>
              Minimum value
              <TextInput
                ref={intKeyMinInputRef}
                disabled={!editable}
                invalid={Boolean(intKeyError)}
                aria-describedby={intKeyError ? intKeyBoundsErrorId : undefined}
                type="number"
                step={1}
                placeholder="Default: 1"
                value={displayedIntKeyMin}
                onChange={(e) => {
                  const raw = e.target.value;
                  setIntKeyMinDraft({ source: fullDraftSourceKey, value: raw });
                  commitIntKeyDraftsIfValid(raw, displayedIntKeyMax);
                }}
                onBlur={() => {
                  if (intKeyError) return;
                  if (commitIntKeyDraftsIfValid(displayedIntKeyMin, displayedIntKeyMax)) {
                    setIntKeyMinDraft(null);
                  }
                }}
                className={`${inputClass} font-mono tabular-nums`}
              />
            </label>
            <label className={labelClass}>
              Maximum value
              <TextInput
                disabled={!editable}
                invalid={Boolean(intKeyError)}
                aria-describedby={intKeyError ? intKeyBoundsErrorId : undefined}
                type="number"
                step={1}
                placeholder="Column max"
                value={displayedIntKeyMax}
                onChange={(e) => {
                  const raw = e.target.value;
                  setIntKeyMaxDraft({ source: fullDraftSourceKey, value: raw });
                  commitIntKeyDraftsIfValid(displayedIntKeyMin, raw);
                }}
                onBlur={() => {
                  if (intKeyError) return;
                  if (commitIntKeyDraftsIfValid(displayedIntKeyMin, displayedIntKeyMax)) {
                    setIntKeyMaxDraft(null);
                  }
                }}
                className={`${inputClass} font-mono tabular-nums`}
              />
            </label>
          </div>
          <FieldError id={intKeyBoundsErrorId} error={intKeyError} compact={compact} />
        </div>

        <div className="flex items-start justify-between gap-2">
          <p className="text-[11px] leading-relaxed text-slate-500">
            Bijective Feistel FPE guarantees unique integers within bounds.{' '}
            {intKeyNativeRange ? (
              <>
                Native <span className="font-mono">{intKeyNativeRange.type}</span> range:{' '}
                <span className="font-mono tabular-nums">
                  [{intKeyNativeRange.min.toString()}, {intKeyNativeRange.max.toString()}]
                </span>
                . Blank minimum defaults to <span className="font-mono">1</span>.
              </>
            ) : (
              <>
                Blank minimum defaults to <span className="font-mono">1</span>; leave maximum blank
                for native column max.
              </>
            )}
          </p>
          {editable && hasAnyIntKeyBounds && (
            <button
              type="button"
              onClick={() => {
                armIntKeyResetFocusRestore();
                setIntKeyMinDraft(null);
                setIntKeyMaxDraft(null);
                onChange(null);
              }}
              className="shrink-0 text-[11px] font-medium text-indigo-600 hover:text-indigo-700 hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-500 rounded"
            >
              Reset bounds
            </button>
          )}
        </div>
      </div>
    );
  }

  if (action === 'fake') {
    const showEmailDomain = isEmailFakeKind(params?.kind);
    const activeInvalidEmailDomain =
      emailDomainDraft !== null && emailDomainDraft.source === fullDraftSourceKey
        ? emailDomainDraft.value
        : null;
    const emailDomainInputValue = activeInvalidEmailDomain ?? params?.email_domain ?? '';
    const emailDomainError =
      activeInvalidEmailDomain !== null
        ? validateEmailDomain(activeInvalidEmailDomain)
        : params?.email_domain
          ? validateEmailDomain(params.email_domain)
          : null;
    const emailDomainHelperText =
      params?.kind === 'unique_email'
        ? `Generates deterministic UUID usernames safe for UNIQUE constraints. Leave blank for ${DEFAULT_FAKE_EMAIL_DOMAIN}.`
        : `Leave blank for ${DEFAULT_FAKE_EMAIL_DOMAIN}.`;

    return (
      <div className="space-y-3">
        <div className="space-y-1.5">
          <label className={labelClass}>
            {compact ? 'Fake category' : 'Synthetic kind'}
            <Select
              disabled={!editable}
              value={params?.kind ?? ''}
              onChange={(e) => {
                const nextKind = e.target.value ? (e.target.value as FakeKind) : undefined;
                const nextEmailDomain = isEmailFakeKind(nextKind)
                  ? params?.email_domain
                  : undefined;
                if (!isEmailFakeKind(nextKind)) {
                  setEmailDomainDraft(null);
                }
                if (compact && !nextKind && !params?.link_group && !nextEmailDomain) {
                  onChange(null);
                  return;
                }
                const next: TransformParams = {
                  ...params,
                  kind: nextKind,
                };
                if (nextEmailDomain) {
                  next.email_domain = nextEmailDomain;
                } else {
                  delete next.email_domain;
                }
                onChange(next);
              }}
              className={selectClass}
            >
              <option value="">
                {compact ? 'Auto (infer from path)' : 'Auto (infer from column)'}
              </option>
              {FAKE_KINDS.map((k) => (
                <option key={k} value={k}>
                  {formatFakeKind(k)}
                </option>
              ))}
            </Select>
          </label>
        </div>
        {showEmailDomain && (
          <div className="space-y-1.5">
            <FormField
              id={emailDomainInputId}
              label="Email domain"
              error={emailDomainError}
              hint={!emailDomainError ? emailDomainHelperText : undefined}
              className="space-y-1"
            >
              {(controlProps) => (
                <ClearableTextInput
                  {...controlProps}
                  disabled={!editable}
                  value={emailDomainInputValue}
                  maxLength={MAX_EMAIL_DOMAIN_LEN}
                  placeholder={DEFAULT_FAKE_EMAIL_DOMAIN}
                  clearLabel="Clear email domain"
                  clearButtonContent="Clear"
                  containerClassName="mt-1"
                  onChange={(e) => {
                    const raw = e.target.value;
                    const trimmed = raw.trim();
                    if (!trimmed) {
                      setEmailDomainDraft(null);
                      const next: TransformParams = { ...params };
                      delete next.email_domain;
                      onChange(next);
                      return;
                    }
                    if (validateEmailDomain(trimmed) === null) {
                      setEmailDomainDraft(null);
                      onChange({ ...params, email_domain: trimmed.toLowerCase() });
                    } else {
                      setEmailDomainDraft({
                        source: fullDraftSourceKey,
                        value: raw,
                      });
                    }
                  }}
                  onClear={() => {
                    setEmailDomainDraft(null);
                    const next: TransformParams = { ...params };
                    delete next.email_domain;
                    onChange(next);
                  }}
                  className={
                    compact
                      ? 'rounded-md px-2 py-1 font-mono text-xs'
                      : 'rounded-md px-2.5 py-1.5 font-mono text-xs'
                  }
                  clearButtonClassName="rounded-md"
                />
              )}
            </FormField>
          </div>
        )}
        {extraLinkGroupContent}
        <ConsistentWithField
          action="fake"
          params={params}
          compact={compact}
          tableColumns={tableColumns}
          currentColumnName={currentColumnName}
          editable={editable}
          indented={false}
          collapseEmptyToNull
          onChange={onChange}
        />
      </div>
    );
  }

  if (action === 'date_shift') {
    const maxDaysInput = (extraProps?: Partial<ComponentProps<typeof TextInput>>) => (
      <TextInput
        {...extraProps}
        disabled={!editable}
        type="number"
        min={1}
        max={MAX_SHIFT_DAYS}
        placeholder="180"
        value={displayedMaxDays}
        onChange={(e) => {
          const raw = e.target.value;
          setMaxDaysDraft({ source: fullDraftSourceKey, value: raw });
          const trimmed = raw.trim();
          if (!/^\d+$/.test(trimmed)) return;
          const parsed = Number.parseInt(trimmed, 10);
          if (parsed >= 1 && parsed <= MAX_SHIFT_DAYS && parsed !== params?.max_days) {
            onChange({
              ...params,
              max_days: parsed,
            });
          }
        }}
        onBlur={() => {
          const parsed = parseIntegerDraft(displayedMaxDays);
          setMaxDaysDraft(null);
          if (parsed === null) return;
          const clamped = Math.min(MAX_SHIFT_DAYS, Math.max(1, parsed));
          if (clamped !== params?.max_days) {
            onChange({
              ...params,
              max_days: clamped,
            });
          }
        }}
        className={inputClass}
      />
    );

    return (
      <div className={compact ? 'space-y-2' : 'space-y-3'}>
        {compact ? (
          <label className={labelClass}>
            Max shift days
            {maxDaysInput()}
          </label>
        ) : (
          <FormField label="Max shift days" hint="Must be at least 1 day" className="space-y-1">
            {(controlProps) => maxDaysInput(controlProps)}
          </FormField>
        )}
        <label
          className={
            compact
              ? 'flex items-center gap-2 text-xs text-slate-700 cursor-pointer'
              : 'flex items-start gap-2 pt-0.5 cursor-pointer'
          }
        >
          <Checkbox
            disabled={!editable}
            checked={Boolean(params?.generalize_over_89)}
            onChange={(e) =>
              onChange({
                ...params,
                generalize_over_89: e.target.checked,
              })
            }
            className={compact ? undefined : 'mt-0.5'}
          />
          <span className="text-xs text-slate-700 leading-snug">
            {compact
              ? 'HIPAA Safe Harbor age > 89 top-coding'
              : 'Generalize age > 89 (HIPAA Safe Harbor)'}
          </span>
        </label>
        <ConsistentWithField
          action="date_shift"
          params={params}
          compact={compact}
          tableColumns={tableColumns}
          currentColumnName={currentColumnName}
          editable={editable}
          indented={false}
          collapseEmptyToNull
          onChange={onChange}
        />
      </div>
    );
  }

  if (action === 'generalize') {
    const bucketInput = (extraProps?: Partial<ComponentProps<typeof TextInput>>) => (
      <TextInput
        {...extraProps}
        disabled={!editable}
        type="number"
        min={2}
        value={displayedBucketWidth}
        onChange={(e) => {
          const raw = e.target.value;
          setBucketWidthDraft({ source: fullDraftSourceKey, value: raw });
          const trimmed = raw.trim();
          if (!/^\d+$/.test(trimmed)) return;
          const parsed = Number.parseInt(trimmed, 10);
          if (parsed >= 2 && parsed !== currentBucketWidth) {
            onChange({ mode: { bucket: parsed } });
          }
        }}
        onBlur={() => {
          const parsed = parseIntegerDraft(displayedBucketWidth);
          setBucketWidthDraft(null);
          if (parsed === null) return;
          const clamped = Math.max(2, parsed);
          if (clamped !== currentBucketWidth) {
            onChange({ mode: { bucket: clamped } });
          }
        }}
        className={inputClass}
      />
    );

    const temporalExample = isTemporalGeneralizeModeKey(gModeKey)
      ? TEMPORAL_GENERALIZE_EXAMPLES[gModeKey]
      : null;

    return (
      <div className={compact ? 'grid grid-cols-1 gap-2 sm:grid-cols-2' : 'space-y-3'}>
        <div className={compact ? undefined : 'space-y-1.5'}>
          <label className={labelClass}>
            {compact ? 'Mode' : 'Generalization mode'}
            <Select
              disabled={!editable}
              value={gModeKey}
              onChange={(e) => {
                const val = e.target.value as GeneralizeModeKey;
                if (!val) {
                  onChange(null);
                } else if (val === 'bucket') {
                  onChange({ mode: { bucket: currentBucketWidth } });
                } else {
                  onChange({ mode: val });
                }
              }}
              className={selectClass}
            >
              <option value="">{compact ? 'Auto' : 'Auto (infer from column)'}</option>
              <option value="zip3_safe_harbor">ZIP3 Safe Harbor</option>
              <option value="year_only">Year only</option>
              <option value="month_only">Month (YYYY-MM-01)</option>
              <option value="day_only">Day (YYYY-MM-DD)</option>
              <option value="hour_only">Hour (YYYY-MM-DD HH:00)</option>
              <option value="minute_only">Minute (YYYY-MM-DD HH:MM)</option>
              <option value="second_only">Second (YYYY-MM-DD HH:MM:SS)</option>
              <option value="bucket">Numeric bucket</option>
            </Select>
          </label>
        </div>
        {temporalExample && (
          <div
            data-testid="temporal-generalize-example"
            className={`rounded-lg border border-outline-variant bg-surface-container-low p-3.5 ${
              compact ? 'sm:col-span-2' : ''
            }`}
          >
            <div className="mb-1.5 text-xs font-medium text-on-surface-variant">Example output</div>
            <div className="flex flex-wrap items-center gap-2 font-mono text-xs tabular-nums text-on-surface">
              <span>{temporalExample.before}</span>
              <span className="text-on-surface-variant" aria-hidden="true">
                →
              </span>
              <span className="font-medium text-primary">{temporalExample.after}</span>
            </div>
            <p className="mt-1.5 text-xs text-on-surface-variant">{temporalExample.description}</p>
          </div>
        )}
        {gModeKey === 'bucket' &&
          (compact ? (
            <label className={labelClass}>
              Bucket width
              {bucketInput()}
            </label>
          ) : (
            <FormField label="Bucket width" hint="Must be at least 2" className="space-y-1">
              {(controlProps) => bucketInput(controlProps)}
            </FormField>
          ))}
      </div>
    );
  }

  if (action === 'cast') {
    return (
      <div className={compact ? 'space-y-2' : 'space-y-3'}>
        <div className={compact ? undefined : 'space-y-1.5'}>
          <label className={labelClass}>
            Target logical type
            <Select
              disabled={!editable}
              value={cTypeKey}
              onChange={(e) => {
                const val = e.target.value as CastTypeKey;
                if (!val) {
                  onChange(null);
                } else if (val === 'decimal') {
                  onChange({ target_type: { decimal: currentDecimal } });
                } else if (val === 'fixed_size_binary') {
                  onChange({ target_type: { fixed_size_binary: currentFixedLen } });
                } else {
                  onChange({ target_type: val });
                }
              }}
              className={selectClass}
            >
              <option value="">Default (utf8)</option>
              {SIMPLE_CAST_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
              <option value="decimal">decimal(precision, scale)</option>
              <option value="fixed_size_binary">fixed_size_binary(length)</option>
            </Select>
          </label>
        </div>
        {cTypeKey === 'decimal' && (
          <div className="grid grid-cols-2 gap-2">
            <label className={labelClass}>
              Precision
              <TextInput
                disabled={!editable}
                type="number"
                min={1}
                max={38}
                value={displayedPrecision}
                onChange={(e) => {
                  const raw = e.target.value;
                  setPrecisionDraft({ source: fullDraftSourceKey, value: raw });
                  const trimmed = raw.trim();
                  if (!/^\d+$/.test(trimmed)) return;
                  const parsed = Number.parseInt(trimmed, 10);
                  if (parsed >= 1 && parsed <= 38 && parsed !== currentDecimal.precision) {
                    const nextScale = Math.min(currentDecimal.scale, parsed);
                    if (nextScale !== currentDecimal.scale) {
                      setScaleDraft(null);
                    }
                    onChange({
                      target_type: {
                        decimal: {
                          precision: parsed,
                          scale: nextScale,
                        },
                      },
                    });
                  }
                }}
                onBlur={() => {
                  const parsed = parseIntegerDraft(displayedPrecision);
                  setPrecisionDraft(null);
                  if (parsed === null) return;
                  const clamped = Math.min(38, Math.max(1, parsed));
                  const nextScale = Math.min(currentDecimal.scale, clamped);
                  if (nextScale !== currentDecimal.scale) {
                    setScaleDraft(null);
                  }
                  if (clamped !== currentDecimal.precision || nextScale !== currentDecimal.scale) {
                    onChange({
                      target_type: {
                        decimal: {
                          precision: clamped,
                          scale: nextScale,
                        },
                      },
                    });
                  }
                }}
                className={compact ? inputClass : 'mt-1 w-full rounded-md px-2 py-1 text-xs'}
              />
            </label>
            <label className={labelClass}>
              Scale
              <TextInput
                disabled={!editable}
                type="number"
                min={0}
                max={currentDecimal.precision}
                value={displayedScale}
                onChange={(e) => {
                  const raw = e.target.value;
                  setScaleDraft({ source: fullDraftSourceKey, value: raw });
                  const trimmed = raw.trim();
                  if (!/^\d+$/.test(trimmed)) return;
                  const parsed = Number.parseInt(trimmed, 10);
                  if (
                    parsed >= 0 &&
                    parsed <= currentDecimal.precision &&
                    parsed !== currentDecimal.scale
                  ) {
                    onChange({
                      target_type: {
                        decimal: {
                          precision: currentDecimal.precision,
                          scale: parsed,
                        },
                      },
                    });
                  }
                }}
                onBlur={() => {
                  const parsed = parseIntegerDraft(displayedScale);
                  setScaleDraft(null);
                  if (parsed === null) return;
                  const clamped = Math.min(currentDecimal.precision, Math.max(0, parsed));
                  if (clamped !== currentDecimal.scale) {
                    onChange({
                      target_type: {
                        decimal: {
                          precision: currentDecimal.precision,
                          scale: clamped,
                        },
                      },
                    });
                  }
                }}
                className={compact ? inputClass : 'mt-1 w-full rounded-md px-2 py-1 text-xs'}
              />
            </label>
          </div>
        )}
        {cTypeKey === 'fixed_size_binary' && (
          <label className={labelClass}>
            Byte length
            <TextInput
              disabled={!editable}
              type="number"
              min={1}
              value={displayedFixedLen}
              onChange={(e) => {
                const raw = e.target.value;
                setFixedLenDraft({ source: fullDraftSourceKey, value: raw });
                const trimmed = raw.trim();
                if (!/^\d+$/.test(trimmed)) return;
                const parsed = Number.parseInt(trimmed, 10);
                if (parsed >= 1 && parsed !== currentFixedLen) {
                  onChange({
                    target_type: {
                      fixed_size_binary: parsed,
                    },
                  });
                }
              }}
              onBlur={() => {
                const parsed = parseIntegerDraft(displayedFixedLen);
                setFixedLenDraft(null);
                if (parsed === null) return;
                const clamped = Math.max(1, parsed);
                if (clamped !== currentFixedLen) {
                  onChange({
                    target_type: {
                      fixed_size_binary: clamped,
                    },
                  });
                }
              }}
              className={inputClass}
            />
          </label>
        )}
      </div>
    );
  }

  if (action === 'character_scramble') {
    const preserveCase = params?.preserve_case !== false;
    return (
      <div className={compact ? 'flex flex-wrap items-center gap-x-4 gap-y-1.5' : 'space-y-2.5'}>
        <label
          className={
            compact
              ? 'flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer'
              : 'flex items-start gap-2 pt-0.5 cursor-pointer'
          }
        >
          <Checkbox
            disabled={!editable}
            checked={preserveCase}
            onChange={(e) =>
              onChange({
                ...params,
                preserve_case: e.target.checked,
              })
            }
            className={compact ? undefined : 'mt-0.5'}
          />
          <span className="text-xs text-slate-700 leading-snug">Preserve case</span>
        </label>
        <ConsistentControlSection
          action="character_scramble"
          params={params}
          compact={compact}
          compactLabel="Consistent"
          fullLabel="Consistent (deterministic keyed scramble)"
          tableColumns={tableColumns}
          currentColumnName={currentColumnName}
          editable={editable}
          onChange={onChange}
        />
      </div>
    );
  }

  if (action === 'character_substitution') {
    const preserveCase = params?.preserve_case !== false;
    return (
      <div className={compact ? 'flex flex-wrap items-center gap-x-4 gap-y-1.5' : 'space-y-2.5'}>
        <label
          className={
            compact
              ? 'flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer'
              : 'flex items-start gap-2 pt-0.5 cursor-pointer'
          }
        >
          <Checkbox
            disabled={!editable}
            checked={preserveCase}
            onChange={(e) =>
              onChange({
                ...params,
                preserve_case: e.target.checked,
              })
            }
            className={compact ? undefined : 'mt-0.5'}
          />
          <span className="text-xs text-slate-700 leading-snug">Preserve case</span>
        </label>
        {!compact && (
          <div className="flex items-start gap-2 rounded-lg border border-outline-variant bg-surface-container-low p-2.5 text-xs text-on-surface-variant">
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <p className="leading-snug">
              Maps each character consistently within its Unicode block while preserving punctuation
              and spaces. Safe for primary keys and unique columns.
            </p>
          </div>
        )}
      </div>
    );
  }

  if (action === 'noise') {
    const noiseMode: NoiseMode = params?.noise_mode ?? 'additive';
    const boundsError =
      params?.min !== undefined &&
      params?.min !== null &&
      params?.max !== undefined &&
      params?.max !== null &&
      params.min > params.max
        ? 'Min bound cannot exceed max bound.'
        : null;
    const scaleHint =
      noiseMode === 'multiplicative'
        ? 'Maximum relative perturbation (e.g. 0.05 for ±5%)'
        : 'Maximum absolute perturbation';

    const trimmedNoiseScale = displayedNoiseScale.trim();
    const parsedNoiseScale = parseFiniteNumberDraft(displayedNoiseScale);
    const hasNoiseScaleDraft =
      noiseScaleDraft !== null && noiseScaleDraft.source === fullDraftSourceKey;
    const noiseScaleError =
      trimmedNoiseScale === ''
        ? hasNoiseScaleDraft
          ? 'Scale must be a positive number greater than 0.'
          : null
        : parsedNoiseScale === null || parsedNoiseScale <= 0
          ? 'Scale must be a positive number greater than 0.'
          : null;
    const compactNoiseScaleErrorId = `${editorIdPrefix}-noise-scale-error`;

    const scaleInput = (extraProps?: Partial<ComponentProps<typeof TextInput>>) => (
      <TextInput
        {...extraProps}
        invalid={extraProps?.invalid ?? Boolean(noiseScaleError)}
        disabled={!editable}
        type="number"
        step="any"
        min={0}
        placeholder={noiseMode === 'multiplicative' ? '0.05' : '10'}
        value={displayedNoiseScale}
        onChange={(e) => {
          const raw = e.target.value;
          setNoiseScaleDraft({ source: fullDraftSourceKey, value: raw });
          const parsed = parseFiniteNumberDraft(raw);
          if (parsed !== null && parsed > 0 && parsed !== params?.scale) {
            onChange({
              ...params,
              noise_mode: noiseMode,
              scale: parsed,
            });
          }
        }}
        onBlur={() => {
          const parsed = parseFiniteNumberDraft(displayedNoiseScale);
          if (parsed !== null && parsed > 0) {
            setNoiseScaleDraft(null);
            if (parsed !== params?.scale) {
              onChange({
                ...params,
                noise_mode: noiseMode,
                scale: parsed,
              });
            }
          }
        }}
        className={inputClass}
      />
    );

    const minInput = (extraProps?: Partial<ComponentProps<typeof TextInput>>) => (
      <TextInput
        {...extraProps}
        disabled={!editable}
        type="number"
        step="any"
        placeholder="None"
        value={displayedNoiseMin}
        onChange={(e) => {
          const raw = e.target.value;
          setNoiseMinDraft({ source: fullDraftSourceKey, value: raw });
          const trimmed = raw.trim();
          if (!trimmed) {
            if (params?.min !== undefined && params?.min !== null) {
              onChange({ ...params, min: undefined });
            }
            return;
          }
          const parsed = parseFiniteNumberDraft(trimmed);
          if (parsed !== null && parsed !== params?.min) {
            onChange({ ...params, min: parsed });
          }
        }}
        onBlur={() => {
          const trimmed = displayedNoiseMin.trim();
          setNoiseMinDraft(null);
          if (!trimmed) {
            if (params?.min !== undefined && params?.min !== null) {
              onChange({ ...params, min: undefined });
            }
            return;
          }
          const parsed = parseFiniteNumberDraft(trimmed);
          if (parsed !== null && parsed !== params?.min) {
            onChange({ ...params, min: parsed });
          }
        }}
        className={inputClass}
      />
    );

    const maxInput = (extraProps?: Partial<ComponentProps<typeof TextInput>>) => (
      <TextInput
        {...extraProps}
        disabled={!editable}
        type="number"
        step="any"
        placeholder="None"
        value={displayedNoiseMax}
        onChange={(e) => {
          const raw = e.target.value;
          setNoiseMaxDraft({ source: fullDraftSourceKey, value: raw });
          const trimmed = raw.trim();
          if (!trimmed) {
            if (params?.max !== undefined && params?.max !== null) {
              onChange({ ...params, max: undefined });
            }
            return;
          }
          const parsed = parseFiniteNumberDraft(trimmed);
          if (parsed !== null && parsed !== params?.max) {
            onChange({ ...params, max: parsed });
          }
        }}
        onBlur={() => {
          const trimmed = displayedNoiseMax.trim();
          setNoiseMaxDraft(null);
          if (!trimmed) {
            if (params?.max !== undefined && params?.max !== null) {
              onChange({ ...params, max: undefined });
            }
            return;
          }
          const parsed = parseFiniteNumberDraft(trimmed);
          if (parsed !== null && parsed !== params?.max) {
            onChange({ ...params, max: parsed });
          }
        }}
        className={inputClass}
      />
    );

    const handleNoiseModeKeyDown = (
      event: KeyboardEvent<HTMLButtonElement>,
      currentIndex: number,
    ) => {
      if (!editable) return;
      let nextIndex: number;
      switch (event.key) {
        case 'ArrowRight':
        case 'ArrowDown':
          nextIndex = (currentIndex + 1) % NOISE_MODE_OPTIONS.length;
          break;
        case 'ArrowLeft':
        case 'ArrowUp':
          nextIndex = (currentIndex - 1 + NOISE_MODE_OPTIONS.length) % NOISE_MODE_OPTIONS.length;
          break;
        default:
          return;
      }

      event.preventDefault();
      const nextMode = NOISE_MODE_OPTIONS[nextIndex];
      if (!nextMode) return;
      onChange({
        ...params,
        noise_mode: nextMode,
      });
      noiseModeRadioRefs.current.get(nextMode)?.focus();
    };

    return (
      <div className={compact ? 'space-y-2' : 'space-y-3'}>
        <div className="space-y-1.5">
          <span id={noiseModeLabelId} className={labelClass}>
            Noise Mode
          </span>
          <div
            role="radiogroup"
            aria-labelledby={noiseModeLabelId}
            className="grid grid-cols-2 gap-1 rounded-lg bg-slate-100 p-1"
          >
            {NOISE_MODE_OPTIONS.map((modeOption, index) => {
              const active = noiseMode === modeOption;
              return (
                <button
                  key={modeOption}
                  ref={(el) => {
                    if (el) {
                      noiseModeRadioRefs.current.set(modeOption, el);
                    } else {
                      noiseModeRadioRefs.current.delete(modeOption);
                    }
                  }}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  tabIndex={active ? 0 : -1}
                  disabled={!editable}
                  onClick={() =>
                    onChange({
                      ...params,
                      noise_mode: modeOption,
                    })
                  }
                  onKeyDown={(event) => handleNoiseModeKeyDown(event, index)}
                  className={
                    active
                      ? 'rounded-md bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-900 shadow-xs transition-colors'
                      : 'rounded-md px-2.5 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:text-slate-900 disabled:opacity-50'
                  }
                >
                  {modeOption === 'additive' ? 'Additive' : 'Multiplicative'}
                </button>
              );
            })}
          </div>
        </div>

        {compact ? (
          <div>
            <label className={labelClass}>
              Scale
              {scaleInput({
                'aria-describedby': noiseScaleError ? compactNoiseScaleErrorId : undefined,
              })}
            </label>
            <FieldError
              id={compactNoiseScaleErrorId}
              error={noiseScaleError}
              live="polite"
              compact
            />
          </div>
        ) : (
          <FormField label="Scale" hint={scaleHint} error={noiseScaleError} className="space-y-1">
            {(controlProps) => scaleInput(controlProps)}
          </FormField>
        )}

        <div className="space-y-1">
          <div className="grid grid-cols-2 gap-2">
            <label className={labelClass}>
              Min bound
              {minInput({
                invalid: Boolean(boundsError),
                'aria-describedby': boundsError ? noiseBoundsErrorId : undefined,
              })}
            </label>
            <label className={labelClass}>
              Max bound
              {maxInput({
                invalid: Boolean(boundsError),
                'aria-describedby': boundsError ? noiseBoundsErrorId : undefined,
              })}
            </label>
          </div>
          <FieldError id={noiseBoundsErrorId} error={boundsError} live="polite" />
        </div>

        <ConsistentControlSection
          action="noise"
          params={params}
          compact={compact}
          compactLabel="Consistent (keyed)"
          fullLabel="Consistent output (keyed)"
          tableColumns={tableColumns}
          currentColumnName={currentColumnName}
          editable={editable}
          onChange={onChange}
        />

        <PreserveNullsCheckbox
          params={params}
          compact={compact}
          editable={editable}
          onChange={onChange}
        />
      </div>
    );
  }

  if (action === 'find_and_replace') {
    const findValue = params?.find ?? '';
    const replaceValue = params?.replace ?? '';
    const useRegex = params?.use_regex === true;
    const { findError, replaceError } = validateFindAndReplaceParams(params);

    const findInput = (extraProps?: Partial<ComponentProps<typeof TextInput>>) => (
      <TextInput
        {...extraProps}
        disabled={!editable}
        value={findValue}
        onChange={(e) =>
          onChange({
            ...params,
            find: e.target.value,
            replace: replaceValue,
            use_regex: useRegex,
          })
        }
        placeholder={useRegex ? 'e.g. prod\\.[a-z]+\\.example' : 'e.g. prod.example.test'}
        className={`${inputClass} font-mono`}
      />
    );

    const replaceInput = (extraProps?: Partial<ComponentProps<typeof TextInput>>) => (
      <TextInput
        {...extraProps}
        disabled={!editable}
        value={replaceValue}
        onChange={(e) =>
          onChange({
            ...params,
            find: findValue,
            replace: e.target.value,
            use_regex: useRegex,
          })
        }
        placeholder="e.g. staging.example.test"
        className={`${inputClass} font-mono`}
      />
    );

    const findErrorId = `${editorIdPrefix}-find-error`;
    const replaceErrorId = `${editorIdPrefix}-replace-error`;

    return (
      <div className={compact ? 'space-y-2' : 'space-y-3'}>
        {compact ? (
          <div>
            <label className={labelClass}>
              Find
              {findInput({
                invalid: Boolean(findError),
                'aria-describedby': findError ? findErrorId : undefined,
              })}
            </label>
            <FieldError id={findErrorId} error={findError} live="polite" />
          </div>
        ) : (
          <FormField label="Find" error={findError} className="space-y-1">
            {(controlProps) => findInput(controlProps)}
          </FormField>
        )}

        {compact ? (
          <div>
            <label className={labelClass}>
              Replace
              {replaceInput({
                invalid: Boolean(replaceError),
                'aria-describedby': replaceError ? replaceErrorId : undefined,
              })}
            </label>
            <FieldError id={replaceErrorId} error={replaceError} live="polite" />
          </div>
        ) : (
          <FormField
            label="Replace"
            error={replaceError}
            hint="Leave blank to remove matched text."
            className="space-y-1"
          >
            {(controlProps) => replaceInput(controlProps)}
          </FormField>
        )}

        <div className="space-y-1">
          <label
            className={
              compact
                ? 'flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer'
                : 'flex items-start gap-2 pt-0.5 cursor-pointer'
            }
          >
            <Checkbox
              disabled={!editable}
              checked={useRegex}
              onChange={(e) =>
                onChange({
                  ...params,
                  find: findValue,
                  replace: replaceValue,
                  use_regex: e.target.checked,
                })
              }
              className={compact ? undefined : 'mt-0.5'}
            />
            <span className="text-xs text-slate-700 leading-snug">Use regular expression</span>
          </label>
          {!compact && (
            <p className="pl-6 text-[11px] text-slate-500 leading-snug">
              Unmatched rows and NULL cells stay unchanged.
            </p>
          )}
        </div>
      </div>
    );
  }

  if (action === 'constant') {
    const valueInput = (extraProps?: Partial<ComponentProps<typeof TextInput>>) => (
      <TextInput
        {...extraProps}
        disabled={!editable}
        value={params?.value ?? ''}
        onChange={(e) =>
          onChange({
            ...params,
            value: e.target.value,
          })
        }
        placeholder="e.g. ACTIVE, 0, true, 2024-01-01"
        className={`${inputClass} font-mono`}
      />
    );

    return (
      <div className={compact ? 'space-y-2' : 'space-y-3'}>
        {compact ? (
          <label className={labelClass}>
            Constant value
            {valueInput()}
          </label>
        ) : (
          <FormField
            label="Constant value"
            hint="Parsed as the column's logical type (e.g. ACTIVE, 0, true, 2024-01-01)"
            className="space-y-1"
          >
            {(controlProps) => valueInput(controlProps)}
          </FormField>
        )}
        <PreserveNullsCheckbox
          params={params}
          compact={compact}
          editable={editable}
          onChange={onChange}
        />
      </div>
    );
  }

  if (action === 'categorical') {
    const trimmedMaxCategories = displayedMaxCategories.trim();
    const parsedMaxCategories = parseIntegerDraft(displayedMaxCategories);
    const maxCategoriesError =
      trimmedMaxCategories !== '' &&
      (parsedMaxCategories === null || parsedMaxCategories < 1 || parsedMaxCategories > 100000)
        ? 'Max distinct categories must be a whole number between 1 and 100000.'
        : null;
    const maxCategoriesErrorId = `${editorIdPrefix}-max-categories-error`;

    const dpEnabled = params?.differential_privacy === true;
    const dpSwitchId = `${editorIdPrefix}-dp-toggle`;
    const dpEpsilonErrorId = `${editorIdPrefix}-dp-epsilon-error`;
    const dpMinCountErrorId = `${editorIdPrefix}-dp-min-count-error`;

    const trimmedDpEpsilon = displayedDpEpsilon.trim();
    const parsedDpEpsilon = trimmedDpEpsilon === '' ? null : Number(trimmedDpEpsilon);
    const dpEpsilonError = !dpEnabled
      ? null
      : trimmedDpEpsilon !== '' &&
          (parsedDpEpsilon === null ||
            !Number.isFinite(parsedDpEpsilon) ||
            parsedDpEpsilon < MIN_CATEGORICAL_DP_EPSILON ||
            parsedDpEpsilon > MAX_CATEGORICAL_DP_EPSILON)
        ? `Privacy budget (epsilon) must be between ${MIN_CATEGORICAL_DP_EPSILON} and ${MAX_CATEGORICAL_DP_EPSILON}.`
        : isLowerEnvPhiDirect &&
            (parsedDpEpsilon ?? DEFAULT_CATEGORICAL_DP_EPSILON) >
              MAX_LOWER_ENV_CATEGORICAL_DP_EPSILON
          ? `Lower-env PHI requires epsilon ≤ ${MAX_LOWER_ENV_CATEGORICAL_DP_EPSILON}.`
          : null;

    const trimmedDpMinCount = displayedDpMinCategoryCount.trim();
    const parsedDpMinCount = parseIntegerDraft(displayedDpMinCategoryCount);
    const dpMinCountError = !dpEnabled
      ? null
      : trimmedDpMinCount !== '' &&
          (parsedDpMinCount === null ||
            parsedDpMinCount < MIN_CATEGORICAL_DP_MIN_CATEGORY_COUNT ||
            parsedDpMinCount > MAX_CATEGORICAL_DP_MIN_CATEGORY_COUNT)
        ? `Min category count must be a whole number between ${MIN_CATEGORICAL_DP_MIN_CATEGORY_COUNT} and ${MAX_CATEGORICAL_DP_MIN_CATEGORY_COUNT}.`
        : isLowerEnvPhiDirect &&
            (parsedDpMinCount ?? DEFAULT_CATEGORICAL_DP_MIN_CATEGORY_COUNT) <
              MIN_LOWER_ENV_CATEGORICAL_DP_MIN_CATEGORY_COUNT
          ? `Lower-env PHI requires min category count ≥ ${MIN_LOWER_ENV_CATEGORICAL_DP_MIN_CATEGORY_COUNT}.`
          : null;

    const handleToggleDp = () => {
      if (!editable) return;
      setDpEpsilonDraft(null);
      setDpMinCategoryCountDraft(null);
      if (dpEnabled) {
        const next: TransformParams = { ...params };
        delete next.differential_privacy;
        delete next.dp_epsilon;
        delete next.dp_min_category_count;
        onChange(Object.keys(next).length > 0 ? next : null);
      } else {
        onChange({
          ...params,
          differential_privacy: true,
          dp_epsilon: params?.dp_epsilon ?? DEFAULT_CATEGORICAL_DP_EPSILON,
          dp_min_category_count:
            params?.dp_min_category_count ?? DEFAULT_CATEGORICAL_DP_MIN_CATEGORY_COUNT,
        });
      }
    };

    return (
      <div className={compact ? 'space-y-2' : 'space-y-3'}>
        <ConsistentControlSection
          action="categorical"
          params={params}
          compact={compact}
          compactLabel="Consistent per entity"
          fullLabel="Consistent per entity (keyed deterministic)"
          tableColumns={tableColumns}
          currentColumnName={currentColumnName}
          editable={editable}
          onChange={onChange}
        />

        <div className="rounded-md border border-slate-200 bg-slate-50/60 p-2.5 space-y-2.5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <label
                htmlFor={dpSwitchId}
                className="block text-xs font-semibold text-slate-800 cursor-pointer"
              >
                Differential privacy
              </label>
              <p className="mt-0.5 text-[11px] leading-snug text-slate-500">
                Suppress rare categories and add calibrated Laplace frequency noise.
              </p>
            </div>
            <Switch
              id={dpSwitchId}
              size="sm"
              checked={dpEnabled}
              disabled={!editable}
              onClick={handleToggleDp}
            />
          </div>

          {dpEnabled && (
            <div className={compact ? 'space-y-2' : 'grid grid-cols-1 gap-3 sm:grid-cols-2'}>
              <div>
                <label className={labelClass}>
                  Privacy budget (epsilon)
                  <TextInput
                    disabled={!editable}
                    invalid={Boolean(dpEpsilonError)}
                    aria-describedby={dpEpsilonError ? dpEpsilonErrorId : undefined}
                    type="number"
                    step="0.1"
                    min={MIN_CATEGORICAL_DP_EPSILON}
                    max={MAX_CATEGORICAL_DP_EPSILON}
                    placeholder={String(DEFAULT_CATEGORICAL_DP_EPSILON)}
                    value={displayedDpEpsilon}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setDpEpsilonDraft({ source: fullDraftSourceKey, value: raw });
                      const trimmed = raw.trim();
                      if (!trimmed) {
                        const next: TransformParams = { ...params };
                        delete next.dp_epsilon;
                        onChange(Object.keys(next).length > 0 ? next : null);
                        return;
                      }
                      const parsed = Number(trimmed);
                      if (
                        Number.isFinite(parsed) &&
                        parsed >= MIN_CATEGORICAL_DP_EPSILON &&
                        parsed <= MAX_CATEGORICAL_DP_EPSILON
                      ) {
                        onChange({
                          ...params,
                          differential_privacy: true,
                          dp_epsilon: parsed,
                        });
                      }
                    }}
                    onBlur={() => {
                      const trimmed = displayedDpEpsilon.trim();
                      if (!trimmed) {
                        setDpEpsilonDraft(null);
                        return;
                      }
                      const parsed = Number(trimmed);
                      if (
                        Number.isFinite(parsed) &&
                        parsed >= MIN_CATEGORICAL_DP_EPSILON &&
                        parsed <= MAX_CATEGORICAL_DP_EPSILON
                      ) {
                        setDpEpsilonDraft(null);
                        if (parsed !== params?.dp_epsilon) {
                          onChange({
                            ...params,
                            differential_privacy: true,
                            dp_epsilon: parsed,
                          });
                        }
                      }
                    }}
                    className={inputClass}
                  />
                </label>
                <FieldError
                  id={dpEpsilonErrorId}
                  error={dpEpsilonError}
                  live="polite"
                  className="mt-1 text-[11px]"
                />
              </div>

              <div>
                <label className={labelClass}>
                  Min category count
                  <TextInput
                    disabled={!editable}
                    invalid={Boolean(dpMinCountError)}
                    aria-describedby={dpMinCountError ? dpMinCountErrorId : undefined}
                    type="number"
                    min={MIN_CATEGORICAL_DP_MIN_CATEGORY_COUNT}
                    max={MAX_CATEGORICAL_DP_MIN_CATEGORY_COUNT}
                    placeholder={String(DEFAULT_CATEGORICAL_DP_MIN_CATEGORY_COUNT)}
                    value={displayedDpMinCategoryCount}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setDpMinCategoryCountDraft({ source: fullDraftSourceKey, value: raw });
                      const trimmed = raw.trim();
                      if (!trimmed) {
                        const next: TransformParams = { ...params };
                        delete next.dp_min_category_count;
                        onChange(Object.keys(next).length > 0 ? next : null);
                        return;
                      }
                      const parsed = parseIntegerDraft(trimmed);
                      if (
                        parsed !== null &&
                        parsed >= MIN_CATEGORICAL_DP_MIN_CATEGORY_COUNT &&
                        parsed <= MAX_CATEGORICAL_DP_MIN_CATEGORY_COUNT
                      ) {
                        onChange({
                          ...params,
                          differential_privacy: true,
                          dp_min_category_count: parsed,
                        });
                      }
                    }}
                    onBlur={() => {
                      const trimmed = displayedDpMinCategoryCount.trim();
                      if (!trimmed) {
                        setDpMinCategoryCountDraft(null);
                        return;
                      }
                      const parsed = parseIntegerDraft(trimmed);
                      if (
                        parsed !== null &&
                        parsed >= MIN_CATEGORICAL_DP_MIN_CATEGORY_COUNT &&
                        parsed <= MAX_CATEGORICAL_DP_MIN_CATEGORY_COUNT
                      ) {
                        setDpMinCategoryCountDraft(null);
                        if (parsed !== params?.dp_min_category_count) {
                          onChange({
                            ...params,
                            differential_privacy: true,
                            dp_min_category_count: parsed,
                          });
                        }
                      }
                    }}
                    className={inputClass}
                  />
                </label>
                <FieldError
                  id={dpMinCountErrorId}
                  error={dpMinCountError}
                  live="polite"
                  className="mt-1 text-[11px]"
                />
              </div>
            </div>
          )}

          {dpEnabled && dpSummary && (
            <div
              data-testid="dp-suitability-preview"
              className={`rounded-md border p-2.5 text-xs ${
                dpSummary.unsuitable
                  ? 'border-amber-300 bg-amber-50/90 text-amber-950'
                  : 'border-slate-200 bg-white text-slate-800'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-[11px] tracking-tight">
                  DP suitability preview
                </span>
                <span
                  className={`rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${
                    dpSummary.unsuitable
                      ? 'bg-amber-100 text-amber-900'
                      : 'bg-emerald-50 text-emerald-800'
                  }`}
                >
                  {dpSummary.surviving_categories === 0
                    ? '0 surviving (NULL output)'
                    : dpSummary.unsuitable
                      ? `${dpSummary.surviving_categories} surviving (low utility)`
                      : `${dpSummary.surviving_categories} surviving`}
                </span>
              </div>
              <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
                <div className="flex items-center justify-between gap-1.5">
                  <dt className="text-slate-600">Surviving categories</dt>
                  <dd className="shrink-0 whitespace-nowrap font-mono font-medium tabular-nums">
                    {dpSummary.surviving_categories}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-1.5">
                  <dt className="text-slate-600">Effective threshold</dt>
                  <dd className="shrink-0 whitespace-nowrap font-mono font-medium tabular-nums">
                    ≥ {dpSummary.effective_threshold}
                  </dd>
                </div>
              </dl>
              <p
                className={`mt-1.5 text-[11px] leading-snug ${
                  dpSummary.unsuitable ? 'font-medium text-amber-900' : 'text-slate-500'
                }`}
              >
                {dpSummary.surviving_categories === 0
                  ? `No categories survived noisy thresholding (threshold ≥ ${dpSummary.effective_threshold}); output will be NULL. Consider tokenize, fake, or custom_categorical for high-cardinality columns.`
                  : dpSummary.unsuitable
                    ? `Only 1 category survived noisy thresholding (threshold ≥ ${dpSummary.effective_threshold}); output collapses to a single value. Consider tokenize, fake, or custom_categorical for high-cardinality columns.`
                    : `Laplace noise is added before thresholding at ≥ ${dpSummary.effective_threshold} so rare categories are suppressed without leaking exact counts.`}
              </p>
            </div>
          )}
        </div>

        {showPartitionControls && (
          <PartitionByField
            selectedColumns={selectedPartitionBy}
            tableColumns={tableColumns}
            currentColumnName={currentColumnName}
            editable={editable}
            selectId={`${editorIdPrefix}-partition-by-add`}
            labelClassName={labelClass}
            selectClassName={selectClass}
            showOptionalBadge
            helperText="Resamples within each unique tuple of sibling Keep, Categorical, or hidden columns."
            errorTestId="categorical-partition-by-error"
            onAddColumn={handleAddPartitionColumn}
            onRemoveColumn={handleRemovePartitionColumn}
          />
        )}

        <div className={compact ? 'space-y-2' : 'grid grid-cols-1 gap-3 sm:grid-cols-2'}>
          <div>
            <label className={labelClass}>
              Max distinct categories
              <TextInput
                disabled={!editable}
                invalid={Boolean(maxCategoriesError)}
                aria-describedby={maxCategoriesError ? maxCategoriesErrorId : undefined}
                type="number"
                min={1}
                max={100000}
                placeholder="10000"
                value={displayedMaxCategories}
                onChange={(e) => {
                  const raw = e.target.value;
                  setMaxCategoriesDraft({ source: fullDraftSourceKey, value: raw });
                  const trimmed = raw.trim();
                  if (!trimmed) {
                    const next: TransformParams = { ...params };
                    delete next.max_categories;
                    onChange(Object.keys(next).length > 0 ? next : null);
                    return;
                  }
                  const parsed = parseIntegerDraft(trimmed);
                  if (parsed !== null && parsed >= 1 && parsed <= 100000) {
                    onChange({
                      ...params,
                      max_categories: parsed,
                    });
                  }
                }}
                onBlur={() => {
                  const trimmed = displayedMaxCategories.trim();
                  if (!trimmed) {
                    setMaxCategoriesDraft(null);
                    return;
                  }
                  const parsed = parseIntegerDraft(trimmed);
                  if (parsed !== null && parsed >= 1 && parsed <= 100000) {
                    setMaxCategoriesDraft(null);
                    if (parsed !== params?.max_categories) {
                      onChange({
                        ...params,
                        max_categories: parsed,
                      });
                    }
                  }
                }}
                className={inputClass}
              />
            </label>
            <FieldError
              id={maxCategoriesErrorId}
              error={maxCategoriesError}
              live="polite"
              className="mt-1 text-[11px]"
            />
          </div>

          <MaxPartitionsField
            value={displayedMaxPartitions}
            persistedValue={params?.max_partitions}
            editable={editable}
            errorId={`${editorIdPrefix}-max-partitions-error`}
            labelClassName={labelClass}
            inputClassName={inputClass}
            onDraftChange={handleMaxPartitionsDraftChange}
            onDraftClear={handleMaxPartitionsDraftClear}
            onCommit={handleMaxPartitionsCommit}
          />
        </div>

        {selectedPartitionBy.length > 0 && partitionSummary && (
          <PartitionCardinalityPreview summary={partitionSummary} />
        )}

        <p className="text-[11px] text-slate-500 leading-snug">
          Preserves observed column frequencies and NULL rates via two-pass profiling.
        </p>
      </div>
    );
  }

  if (action === 'continuous') {
    const dpEnabled = Boolean(params?.differential_privacy);

    const trimmedEpsilon = displayedContinuousEpsilon.trim();
    const parsedEpsilon = parseFiniteNumberDraft(displayedContinuousEpsilon);
    const epsilonError = !dpEnabled
      ? null
      : trimmedEpsilon !== '' &&
          (parsedEpsilon === null ||
            parsedEpsilon < MIN_CONTINUOUS_DP_EPSILON ||
            parsedEpsilon > MAX_CONTINUOUS_DP_EPSILON)
        ? `Epsilon must be a finite number between ${MIN_CONTINUOUS_DP_EPSILON} and ${MAX_CONTINUOUS_DP_EPSILON}.`
        : isLowerEnvPhiDirect &&
            (parsedEpsilon ?? DEFAULT_CONTINUOUS_DP_EPSILON) > MAX_LOWER_ENV_CONTINUOUS_DP_EPSILON
          ? `Lower-env PHI requires epsilon <= ${MAX_LOWER_ENV_CONTINUOUS_DP_EPSILON}.`
          : null;
    const epsilonErrorId = `${editorIdPrefix}-continuous-epsilon-error`;

    const trimmedMinPartSize = displayedContinuousMinPartitionSize.trim();
    const parsedMinPartSize = parseIntegerDraft(displayedContinuousMinPartitionSize);
    const minPartSizeError = !dpEnabled
      ? null
      : trimmedMinPartSize !== '' &&
          (parsedMinPartSize === null ||
            parsedMinPartSize < MIN_CONTINUOUS_DP_MIN_PARTITION_SIZE ||
            parsedMinPartSize > MAX_CONTINUOUS_DP_MIN_PARTITION_SIZE)
        ? `Min partition size must be a whole number between ${MIN_CONTINUOUS_DP_MIN_PARTITION_SIZE} and ${MAX_CONTINUOUS_DP_MIN_PARTITION_SIZE}.`
        : isLowerEnvPhiDirect &&
            (parsedMinPartSize ?? DEFAULT_CONTINUOUS_DP_MIN_PARTITION_SIZE) <
              MIN_LOWER_ENV_CONTINUOUS_DP_MIN_PARTITION_SIZE
          ? `Lower-env PHI requires min partition size >= ${MIN_LOWER_ENV_CONTINUOUS_DP_MIN_PARTITION_SIZE}.`
          : null;
    const minPartSizeErrorId = `${editorIdPrefix}-continuous-min-part-size-error`;

    const trimmedMin = displayedContinuousMin.trim();
    const parsedMin = parseFiniteNumberDraft(displayedContinuousMin);
    const trimmedMax = displayedContinuousMax.trim();
    const parsedMax = parseFiniteNumberDraft(displayedContinuousMax);
    let boundsError: string | null = null;
    if (trimmedMin !== '' && parsedMin === null) {
      boundsError = 'Min bound must be a finite number.';
    } else if (trimmedMax !== '' && parsedMax === null) {
      boundsError = 'Max bound must be a finite number.';
    } else if (
      trimmedMin !== '' &&
      trimmedMax !== '' &&
      parsedMin !== null &&
      parsedMax !== null &&
      parsedMin >= parsedMax
    ) {
      boundsError = 'Min bound must be strictly less than max bound.';
    } else if (dpEnabled && (trimmedMin === '' || trimmedMax === '')) {
      boundsError = 'Differential privacy requires finite min clip and max clip bounds.';
    } else if (
      dpEnabled &&
      parsedMin !== null &&
      parsedMax !== null &&
      (!Number.isFinite(parsedMax - parsedMin) ||
        !Number.isFinite((parsedMax - parsedMin) * (parsedMax - parsedMin)))
    ) {
      boundsError = 'Clip bound span (max - min) overflows finite DP sensitivity.';
    }
    const boundsErrorId = `${editorIdPrefix}-continuous-bounds-error`;
    const dpSwitchId = `${editorIdPrefix}-continuous-dp-switch`;

    const handleToggleDp = () => {
      if (!editable) return;
      setContinuousEpsilonDraft(null);
      setContinuousMinPartitionSizeDraft(null);
      if (dpEnabled) {
        const next: TransformParams = { ...params };
        delete next.differential_privacy;
        delete next.epsilon;
        delete next.min_partition_size;
        onChange(Object.keys(next).length > 0 ? next : null);
      } else {
        onChange({
          ...params,
          differential_privacy: true,
          epsilon: params?.epsilon ?? DEFAULT_CONTINUOUS_DP_EPSILON,
          min_partition_size:
            params?.min_partition_size ?? DEFAULT_CONTINUOUS_DP_MIN_PARTITION_SIZE,
        });
      }
    };

    const { isNearCap: isNearPartitionCap, percent: partitionPercent } =
      computePartitionCapMetrics(continuousSummary);
    const numberFormatter = new Intl.NumberFormat(undefined, {
      maximumFractionDigits: 2,
    });

    return (
      <div className={compact ? 'space-y-2' : 'space-y-3'}>
        <p className="text-[11px] text-slate-500 leading-snug">
          Fits a statistical distribution per partition and samples correlated numeric values.
        </p>

        {extraLinkGroupContent}

        <div className={compact ? 'space-y-2' : 'grid grid-cols-1 gap-3 sm:grid-cols-[1fr_112px]'}>
          {showPartitionControls && (
            <PartitionByField
              selectedColumns={selectedPartitionBy}
              tableColumns={tableColumns}
              currentColumnName={currentColumnName}
              editable={editable}
              selectId={`${editorIdPrefix}-continuous-partition-by-add`}
              labelClassName={labelClass}
              selectClassName={selectClass}
              errorTestId="continuous-partition-by-error"
              onAddColumn={handleAddPartitionColumn}
              onRemoveColumn={handleRemovePartitionColumn}
            />
          )}

          <MaxPartitionsField
            value={displayedMaxPartitions}
            persistedValue={params?.max_partitions}
            editable={editable}
            errorId={`${editorIdPrefix}-continuous-max-partitions-error`}
            labelClassName={labelClass}
            inputClassName={inputClass}
            onDraftChange={handleMaxPartitionsDraftChange}
            onDraftClear={handleMaxPartitionsDraftClear}
            onCommit={handleMaxPartitionsCommit}
          />
        </div>

        <div className="border-t border-slate-200 pt-3 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor={dpSwitchId} className="text-xs font-medium text-slate-800">
              Differential privacy
            </label>
            <Switch
              id={dpSwitchId}
              size="sm"
              checked={dpEnabled}
              disabled={!editable}
              onClick={handleToggleDp}
              aria-label="Differential privacy"
            />
          </div>

          {isLowerEnvPhiDirect && (
            <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50/90 px-2.5 py-2 text-[11px] leading-snug text-amber-950">
              <TriangleExclamationPoint
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                aria-hidden="true"
              />
              <p>
                Lower-env PHI guardrail: requires epsilon &lt;={' '}
                {MAX_LOWER_ENV_CONTINUOUS_DP_EPSILON.toFixed(1)}, min partition size &gt;={' '}
                {MIN_LOWER_ENV_CONTINUOUS_DP_MIN_PARTITION_SIZE}, and finite min/max clip bounds.
              </p>
            </div>
          )}

          {dpEnabled && (
            <div className={compact ? 'space-y-2' : 'grid grid-cols-1 gap-3 sm:grid-cols-2'}>
              <div>
                <label className={labelClass}>
                  Epsilon
                  <TextInput
                    disabled={!editable}
                    invalid={Boolean(epsilonError)}
                    aria-describedby={epsilonError ? epsilonErrorId : undefined}
                    type="number"
                    step="any"
                    min={MIN_CONTINUOUS_DP_EPSILON}
                    max={
                      isLowerEnvPhiDirect
                        ? MAX_LOWER_ENV_CONTINUOUS_DP_EPSILON
                        : MAX_CONTINUOUS_DP_EPSILON
                    }
                    placeholder={DEFAULT_CONTINUOUS_DP_EPSILON.toFixed(1)}
                    value={displayedContinuousEpsilon}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setContinuousEpsilonDraft({ source: fullDraftSourceKey, value: raw });
                      const trimmed = raw.trim();
                      if (!trimmed) {
                        const next: TransformParams = { ...params };
                        delete next.epsilon;
                        onChange(Object.keys(next).length > 0 ? next : null);
                        return;
                      }
                      const parsed = parseFiniteNumberDraft(trimmed);
                      if (parsed !== null) {
                        onChange({ ...params, epsilon: parsed });
                      }
                    }}
                    onBlur={() => {
                      const trimmed = displayedContinuousEpsilon.trim();
                      if (!trimmed) {
                        setContinuousEpsilonDraft(null);
                        return;
                      }
                      const parsed = parseFiniteNumberDraft(trimmed);
                      if (parsed !== null) {
                        setContinuousEpsilonDraft(null);
                        if (parsed !== params?.epsilon) {
                          onChange({ ...params, epsilon: parsed });
                        }
                      }
                    }}
                    className={`${inputClass} font-mono`}
                  />
                </label>
                <FieldError
                  id={epsilonErrorId}
                  error={epsilonError}
                  live="polite"
                  className="mt-1 text-[11px]"
                />
              </div>

              <div>
                <label className={labelClass}>
                  Min partition size
                  <TextInput
                    disabled={!editable}
                    invalid={Boolean(minPartSizeError)}
                    aria-describedby={minPartSizeError ? minPartSizeErrorId : undefined}
                    type="number"
                    min={
                      isLowerEnvPhiDirect
                        ? MIN_LOWER_ENV_CONTINUOUS_DP_MIN_PARTITION_SIZE
                        : MIN_CONTINUOUS_DP_MIN_PARTITION_SIZE
                    }
                    max={MAX_CONTINUOUS_DP_MIN_PARTITION_SIZE}
                    placeholder={String(DEFAULT_CONTINUOUS_DP_MIN_PARTITION_SIZE)}
                    value={displayedContinuousMinPartitionSize}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setContinuousMinPartitionSizeDraft({
                        source: fullDraftSourceKey,
                        value: raw,
                      });
                      const trimmed = raw.trim();
                      if (!trimmed) {
                        const next: TransformParams = { ...params };
                        delete next.min_partition_size;
                        onChange(Object.keys(next).length > 0 ? next : null);
                        return;
                      }
                      const parsed = parseFiniteNumberDraft(trimmed);
                      if (parsed !== null) {
                        onChange({ ...params, min_partition_size: parsed });
                      }
                    }}
                    onBlur={() => {
                      const trimmed = displayedContinuousMinPartitionSize.trim();
                      if (!trimmed) {
                        setContinuousMinPartitionSizeDraft(null);
                        return;
                      }
                      const parsed = parseFiniteNumberDraft(trimmed);
                      if (parsed !== null) {
                        setContinuousMinPartitionSizeDraft(null);
                        if (parsed !== params?.min_partition_size) {
                          onChange({ ...params, min_partition_size: parsed });
                        }
                      }
                    }}
                    className={`${inputClass} font-mono`}
                  />
                </label>
                <FieldError
                  id={minPartSizeErrorId}
                  error={minPartSizeError}
                  live="polite"
                  className="mt-1 text-[11px]"
                />
              </div>
            </div>
          )}

          <div>
            <div className={compact ? 'space-y-2' : 'grid grid-cols-1 gap-3 sm:grid-cols-2'}>
              <div>
                <label className={labelClass}>
                  {dpEnabled ? 'Min clip' : 'Min bound'}
                  <TextInput
                    disabled={!editable}
                    invalid={Boolean(boundsError)}
                    aria-describedby={boundsError ? boundsErrorId : undefined}
                    type="number"
                    step="any"
                    placeholder={dpEnabled ? '30000' : 'Optional'}
                    value={displayedContinuousMin}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setContinuousMinDraft({ source: fullDraftSourceKey, value: raw });
                      const trimmed = raw.trim();
                      if (!trimmed) {
                        const next: TransformParams = { ...params };
                        delete next.min;
                        onChange(Object.keys(next).length > 0 ? next : null);
                        return;
                      }
                      const parsed = parseFiniteNumberDraft(trimmed);
                      if (parsed !== null) {
                        onChange({ ...params, min: parsed });
                      }
                    }}
                    onBlur={() => {
                      const trimmed = displayedContinuousMin.trim();
                      if (!trimmed) {
                        setContinuousMinDraft(null);
                        return;
                      }
                      const parsed = parseFiniteNumberDraft(trimmed);
                      if (parsed !== null) {
                        setContinuousMinDraft(null);
                        if (parsed !== params?.min) {
                          onChange({ ...params, min: parsed });
                        }
                      }
                    }}
                    className={`${inputClass} font-mono`}
                  />
                </label>
              </div>

              <div>
                <label className={labelClass}>
                  {dpEnabled ? 'Max clip' : 'Max bound'}
                  <TextInput
                    disabled={!editable}
                    invalid={Boolean(boundsError)}
                    aria-describedby={boundsError ? boundsErrorId : undefined}
                    type="number"
                    step="any"
                    placeholder={dpEnabled ? '400000' : 'Optional'}
                    value={displayedContinuousMax}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setContinuousMaxDraft({ source: fullDraftSourceKey, value: raw });
                      const trimmed = raw.trim();
                      if (!trimmed) {
                        const next: TransformParams = { ...params };
                        delete next.max;
                        onChange(Object.keys(next).length > 0 ? next : null);
                        return;
                      }
                      const parsed = parseFiniteNumberDraft(trimmed);
                      if (parsed !== null) {
                        onChange({ ...params, max: parsed });
                      }
                    }}
                    onBlur={() => {
                      const trimmed = displayedContinuousMax.trim();
                      if (!trimmed) {
                        setContinuousMaxDraft(null);
                        return;
                      }
                      const parsed = parseFiniteNumberDraft(trimmed);
                      if (parsed !== null) {
                        setContinuousMaxDraft(null);
                        if (parsed !== params?.max) {
                          onChange({ ...params, max: parsed });
                        }
                      }
                    }}
                    className={`${inputClass} font-mono`}
                  />
                </label>
              </div>
            </div>

            <FieldError
              id={boundsErrorId}
              error={boundsError}
              live="polite"
              className="mt-1 text-[11px]"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-start gap-x-5 gap-y-2 pt-0.5">
          <ConsistentControlSection
            action="continuous"
            params={params}
            compact={compact}
            compactLabel="Consistent per entity"
            fullLabel="Consistent per entity"
            tableColumns={tableColumns}
            currentColumnName={currentColumnName}
            editable={editable}
            onChange={onChange}
          />
          <label className="inline-flex items-center gap-2 text-xs text-slate-700">
            <Checkbox
              disabled={!editable}
              checked={params?.preserve_nulls !== false}
              onChange={(e) =>
                onChange({
                  ...params,
                  preserve_nulls: e.target.checked,
                })
              }
            />
            Preserve nulls
          </label>
        </div>

        {continuousSummary && (
          <div
            data-testid="continuous-distribution-preview"
            className={`rounded-lg border p-3 text-xs ${
              isNearPartitionCap
                ? 'border-amber-300 bg-amber-50/80 text-amber-950'
                : 'border-slate-200 bg-slate-50/90 text-slate-800'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-[11px] tracking-tight text-slate-900">
                Distribution preview (scrubbed)
              </span>
              <span className="font-mono text-[11px] font-medium text-slate-600 tabular-nums">
                Observed partitions: {continuousSummary.observed_partitions} /{' '}
                {continuousSummary.max_partitions}
              </span>
            </div>
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
              <div
                className={`h-full rounded-full transition-all ${
                  isNearPartitionCap ? 'bg-amber-500' : 'bg-indigo-600'
                }`}
                style={{ width: `${Math.max(partitionPercent, 4)}%` }}
              />
            </div>
            <div className="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-3">
              <div className="rounded-md border border-slate-200 bg-white px-2.5 py-2">
                <div className="text-[11px] text-slate-500">Fitted mean</div>
                <div className="mt-0.5 font-mono text-xs font-semibold text-slate-900 tabular-nums">
                  {continuousSummary.mean !== undefined && continuousSummary.mean !== null
                    ? numberFormatter.format(continuousSummary.mean)
                    : '—'}
                </div>
              </div>
              <div className="rounded-md border border-slate-200 bg-white px-2.5 py-2">
                <div className="text-[11px] text-slate-500">Std dev</div>
                <div className="mt-0.5 font-mono text-xs font-semibold text-slate-900 tabular-nums">
                  {continuousSummary.std_dev !== undefined && continuousSummary.std_dev !== null
                    ? numberFormatter.format(continuousSummary.std_dev)
                    : '—'}
                </div>
              </div>
              {(continuousSummary.correlations ?? []).map((corr) => (
                <div
                  key={`${corr.column_a}:${corr.column_b}`}
                  className="rounded-md border border-slate-200 bg-white px-2.5 py-2"
                >
                  <div className="text-[11px] text-slate-500 truncate">
                    Linked r({corr.column_a}, {corr.column_b})
                  </div>
                  <div className="mt-0.5 font-mono text-xs font-semibold text-slate-900 tabular-nums">
                    {corr.correlation.toFixed(2)}
                  </div>
                </div>
              ))}
            </div>
            {continuousSummary.suppressed_partitions > 0 && (
              <p className="mt-2 text-[11px] text-slate-600">
                {continuousSummary.suppressed_partitions}{' '}
                {continuousSummary.suppressed_partitions === 1 ? 'partition' : 'partitions'}{' '}
                suppressed below min partition size.
              </p>
            )}
            <p className="mt-2 text-[11px] text-slate-500">No raw source rows shown.</p>
          </div>
        )}
      </div>
    );
  }

  if (action === 'custom_categorical') {
    const entries = customCategoryEntries;

    const updateEntries = (nextValues: CustomCategoryValue[]) => {
      onChange({
        ...params,
        values: nextValues,
      });
    };

    const setRowWeightDraft = (rowIndex: number, raw: string | null) => {
      setCategoryWeightDrafts((prev) => {
        const currentValues = prev && prev.source === fullDraftSourceKey ? { ...prev.values } : {};
        if (raw === null) {
          delete currentValues[rowIndex];
        } else {
          currentValues[rowIndex] = raw;
        }
        return Object.keys(currentValues).length > 0
          ? { source: fullDraftSourceKey, values: currentValues }
          : null;
      });
    };

    const handleRemoveEntry = (removeIndex: number) => {
      armCategoryRemovalFocus(removeIndex);
      setCategoryWeightDrafts((prev) => {
        if (!prev || prev.source !== fullDraftSourceKey) return null;
        const shifted: Record<number, string> = {};
        for (const [key, val] of Object.entries(prev.values)) {
          const numKey = Number(key);
          if (numKey < removeIndex) {
            shifted[numKey] = val;
          } else if (numKey > removeIndex) {
            shifted[numKey - 1] = val;
          }
        }
        return Object.keys(shifted).length > 0
          ? { source: fullDraftSourceKey, values: shifted }
          : null;
      });
      updateEntries(entries.filter((_, i) => i !== removeIndex));
    };

    return (
      <div className={compact ? 'space-y-2' : 'space-y-3'}>
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className={labelClass}>Values &amp; weights</span>
            {editable && entries.length < 1024 && (
              <button
                ref={addCategoryValueBtnRef}
                type="button"
                onClick={() => updateEntries([...entries, { value: '', weight: 1 }])}
                className="text-[11px] font-medium text-indigo-600 hover:text-indigo-700 cursor-pointer"
              >
                + Add value
              </button>
            )}
          </div>
          {entries.length === 0 ? (
            <div className="space-y-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-800">
              <p role="alert" className="font-medium">
                At least one category value is required before saving.
              </p>
              {editable && (
                <button
                  type="button"
                  onClick={() => {
                    armLoadDefaultsFocusRestore();
                    setCategoryWeightDrafts(null);
                    updateEntries(defaultCustomCategories());
                  }}
                  className="inline-flex items-center rounded-md border border-outline bg-white px-2.5 py-1 text-xs font-medium text-slate-800 hover:bg-slate-50 cursor-pointer"
                >
                  Load default categories
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-1.5">
              {entries.map((entry, idx) => {
                const draftWeight = activeCategoryWeightDrafts?.[idx];
                const displayedWeight =
                  draftWeight !== undefined
                    ? draftWeight
                    : entry.weight !== undefined && entry.weight !== null
                      ? String(entry.weight)
                      : '';
                const valueError = entry.value.length === 0 ? 'Category value is required.' : null;
                const trimmedWeight = displayedWeight.trim();
                const parsedWeight = parseIntegerDraft(displayedWeight);
                const weightError =
                  trimmedWeight !== ''
                    ? parsedWeight === null || parsedWeight < 1
                      ? 'Weight must be at least 1.'
                      : null
                    : entry.weight !== undefined &&
                        entry.weight !== null &&
                        (!Number.isInteger(entry.weight) || entry.weight < 1)
                      ? 'Weight must be at least 1.'
                      : null;
                const rowError = [valueError, weightError].filter(Boolean).join(' ') || null;
                const rowErrorId = `${editorIdPrefix}-category-row-error-${idx}`;

                return (
                  <div key={idx}>
                    <div className="flex items-center gap-1.5">
                      <TextInput
                        ref={idx === 0 ? firstCategoryValueInputRef : undefined}
                        aria-label={`Category value ${idx + 1}`}
                        invalid={Boolean(valueError)}
                        aria-describedby={valueError ? rowErrorId : undefined}
                        disabled={!editable}
                        placeholder="Value (e.g. Gold)"
                        value={entry.value}
                        onChange={(e) => {
                          const next = entries.map((item, i) =>
                            i === idx ? { ...item, value: e.target.value } : item,
                          );
                          updateEntries(next);
                        }}
                        className={
                          compact
                            ? 'flex-1 rounded-md bg-white px-2 py-1 text-xs'
                            : 'flex-1 rounded-md px-2.5 py-1.5 text-xs'
                        }
                      />
                      <TextInput
                        aria-label={`Category weight ${idx + 1}`}
                        invalid={Boolean(weightError)}
                        aria-describedby={weightError ? rowErrorId : undefined}
                        disabled={!editable}
                        type="number"
                        min={1}
                        placeholder="1"
                        value={displayedWeight}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setRowWeightDraft(idx, raw);
                          const trimmed = raw.trim();
                          if (!trimmed) {
                            const next = entries.map((item, i) => {
                              if (i !== idx) return item;
                              const copy: CustomCategoryValue = { value: item.value };
                              return copy;
                            });
                            updateEntries(next);
                            return;
                          }
                          const parsed = parseIntegerDraft(trimmed);
                          if (parsed !== null && parsed >= 1) {
                            const next = entries.map((item, i) =>
                              i === idx ? { ...item, weight: parsed } : item,
                            );
                            updateEntries(next);
                          }
                        }}
                        onBlur={() => {
                          const trimmed = displayedWeight.trim();
                          if (!trimmed) {
                            setRowWeightDraft(idx, null);
                            return;
                          }
                          const parsed = parseIntegerDraft(trimmed);
                          if (parsed !== null && parsed >= 1) {
                            setRowWeightDraft(idx, null);
                            if (parsed !== entry.weight) {
                              const next = entries.map((item, i) =>
                                i === idx ? { ...item, weight: parsed } : item,
                              );
                              updateEntries(next);
                            }
                          }
                        }}
                        className={
                          compact
                            ? 'w-16 rounded-md bg-white px-2 py-1 text-xs text-right font-mono'
                            : 'w-20 rounded-md px-2 py-1.5 text-xs text-right font-mono'
                        }
                      />
                      {editable && entries.length > 1 && (
                        <button
                          ref={getCategoryRemoveBtnRef(idx)}
                          type="button"
                          aria-label={`Remove category ${idx + 1}`}
                          onClick={() => handleRemoveEntry(idx)}
                          className="inline-flex min-h-6 min-w-6 items-center justify-center rounded text-xs text-slate-600 hover:bg-slate-100 hover:text-slate-800 cursor-pointer"
                        >
                          <span aria-hidden="true">×</span>
                        </button>
                      )}
                    </div>
                    <FieldError id={rowErrorId} error={rowError} live="polite" compact={compact} />
                  </div>
                );
              })}
            </div>
          )}
        </div>
        <ConsistentControlSection
          action="custom_categorical"
          params={params}
          compact={compact}
          compactLabel="Consistent per entity"
          fullLabel="Consistent per entity"
          tableColumns={tableColumns}
          currentColumnName={currentColumnName}
          editable={editable}
          checkboxExtraParams={entries.length > 0 ? { values: entries } : undefined}
          selectorExtraParams={{ values: entries }}
          onChange={onChange}
        />
        <p className="text-[11px] text-slate-500 leading-snug">
          Use action &apos;categorical&apos; to preserve observed column frequencies.
        </p>
      </div>
    );
  }

  if (action === 'sequential_integer') {
    const parsedStart = parseIntegerDraft(displayedSeqStart);
    const parsedStep = parseIntegerDraft(displayedSeqStep);
    const startError =
      displayedSeqStart.trim() === '' || parsedStart === null
        ? 'Starting point must be an integer.'
        : null;
    const stepError =
      displayedSeqStep.trim() === '' || parsedStep === null || parsedStep < 1
        ? 'Step must be a positive integer (>= 1).'
        : null;
    const seqError = startError ?? stepError;

    return (
      <div className={compact ? 'space-y-2' : 'space-y-3'}>
        {!compact && (
          <div className="flex items-start gap-2 rounded-lg border border-emerald-200/80 bg-emerald-50/60 px-3 py-2 text-xs text-emerald-900">
            <span aria-hidden="true" className="mt-0.5 text-emerald-600">
              ✓
            </span>
            <span>Data-free generator permitted on sensitive lower-env columns.</span>
          </div>
        )}
        <div className="space-y-1">
          <div className="grid grid-cols-2 gap-2">
            <label className={labelClass}>
              Starting point
              <TextInput
                disabled={!editable}
                invalid={Boolean(startError)}
                aria-describedby={seqError ? seqErrorId : undefined}
                type="number"
                step={1}
                placeholder="0"
                value={displayedSeqStart}
                onChange={(e) => {
                  const raw = e.target.value;
                  setSeqStartDraft({ source: fullDraftSourceKey, value: raw });
                  const parsed = parseIntegerDraft(raw);
                  if (parsed !== null && parsed !== params?.start) {
                    onChange({
                      ...params,
                      start: parsed,
                      step: params?.step ?? 1,
                    });
                  }
                }}
                onBlur={() => {
                  const parsed = parseIntegerDraft(displayedSeqStart);
                  if (parsed !== null) {
                    setSeqStartDraft(null);
                    if (parsed !== params?.start) {
                      onChange({
                        ...params,
                        start: parsed,
                        step: params?.step ?? 1,
                      });
                    }
                  }
                }}
                className={inputClass}
              />
            </label>
            <label className={labelClass}>
              Step
              <TextInput
                disabled={!editable}
                invalid={Boolean(stepError)}
                aria-describedby={seqError ? seqErrorId : undefined}
                type="number"
                min={1}
                step={1}
                placeholder="1"
                value={displayedSeqStep}
                onChange={(e) => {
                  const raw = e.target.value;
                  setSeqStepDraft({ source: fullDraftSourceKey, value: raw });
                  const parsed = parseIntegerDraft(raw);
                  if (parsed !== null && parsed >= 1 && parsed !== params?.step) {
                    onChange({
                      ...params,
                      start: params?.start ?? 0,
                      step: parsed,
                    });
                  }
                }}
                onBlur={() => {
                  const parsed = parseIntegerDraft(displayedSeqStep);
                  if (parsed !== null && parsed >= 1) {
                    setSeqStepDraft(null);
                    if (parsed !== params?.step) {
                      onChange({
                        ...params,
                        start: params?.start ?? 0,
                        step: parsed,
                      });
                    }
                  }
                }}
                className={inputClass}
              />
            </label>
          </div>
          <FieldError id={seqErrorId} error={seqError} live="polite" />
        </div>
        {!compact && (
          <p className="text-[11px] text-slate-500 leading-snug">
            Emits strictly increasing integers per partition (not globally unique across
            multi-partition runs or retries); preserves source row order and fails closed on integer
            overflow.
          </p>
        )}
        <PreserveNullsCheckbox
          params={params}
          compact={compact}
          editable={editable}
          onChange={onChange}
        />
      </div>
    );
  }

  if (action === 'random_number') {
    const parsedMin = parseFiniteNumberDraft(displayedRandMin);
    const parsedMax = parseFiniteNumberDraft(displayedRandMax);
    let boundsError: string | null = null;
    if (displayedRandMin.trim() === '' || parsedMin === null) {
      boundsError = 'Min (inclusive) must be a finite number.';
    } else if (displayedRandMax.trim() === '' || parsedMax === null) {
      boundsError = 'Max (exclusive) must be a finite number.';
    } else if (parsedMin >= parsedMax) {
      boundsError = 'Min (inclusive) must be strictly less than Max (exclusive).';
    }

    return (
      <div className={compact ? 'space-y-2' : 'space-y-3'}>
        {!compact && (
          <div className="flex items-start gap-2 rounded-lg border border-emerald-200/80 bg-emerald-50/60 px-3 py-2 text-xs text-emerald-900">
            <span aria-hidden="true" className="mt-0.5 text-emerald-600">
              ✓
            </span>
            <span>Data-free generator permitted on sensitive lower-env columns.</span>
          </div>
        )}
        <div className="space-y-1">
          <div className="grid grid-cols-2 gap-2">
            <label className={labelClass}>
              Min (inclusive)
              <TextInput
                disabled={!editable}
                invalid={Boolean(boundsError)}
                aria-describedby={boundsError ? randBoundsErrorId : undefined}
                type="number"
                step="any"
                placeholder="0"
                value={displayedRandMin}
                onChange={(e) => {
                  const raw = e.target.value;
                  setRandMinDraft({ source: fullDraftSourceKey, value: raw });
                  const parsed = parseFiniteNumberDraft(raw);
                  if (parsed !== null && parsed !== params?.min) {
                    onChange({
                      ...params,
                      min: parsed,
                    });
                  }
                }}
                onBlur={() => {
                  const parsed = parseFiniteNumberDraft(displayedRandMin);
                  if (parsed !== null) {
                    setRandMinDraft(null);
                    if (parsed !== params?.min) {
                      onChange({
                        ...params,
                        min: parsed,
                      });
                    }
                  }
                }}
                className={inputClass}
              />
            </label>
            <label className={labelClass}>
              Max (exclusive)
              <TextInput
                disabled={!editable}
                invalid={Boolean(boundsError)}
                aria-describedby={boundsError ? randBoundsErrorId : undefined}
                type="number"
                step="any"
                placeholder="100"
                value={displayedRandMax}
                onChange={(e) => {
                  const raw = e.target.value;
                  setRandMaxDraft({ source: fullDraftSourceKey, value: raw });
                  const parsed = parseFiniteNumberDraft(raw);
                  if (parsed !== null && parsed !== params?.max) {
                    onChange({
                      ...params,
                      max: parsed,
                    });
                  }
                }}
                onBlur={() => {
                  const parsed = parseFiniteNumberDraft(displayedRandMax);
                  if (parsed !== null) {
                    setRandMaxDraft(null);
                    if (parsed !== params?.max) {
                      onChange({
                        ...params,
                        max: parsed,
                      });
                    }
                  }
                }}
                className={inputClass}
              />
            </label>
          </div>
          <FieldError id={randBoundsErrorId} error={boundsError} live="polite" />
        </div>
        {!compact && (
          <p className="text-[11px] text-slate-500 leading-snug">
            Auto-adapts to integer, float, or decimal column precision.
          </p>
        )}
        <ConsistentControlSection
          action="random_number"
          params={params}
          compact={compact}
          compactLabel="Consistent (keyed)"
          fullLabel="Consistent output (keyed)"
          tableColumns={tableColumns}
          currentColumnName={currentColumnName}
          editable={editable}
          onChange={onChange}
        />
        <PreserveNullsCheckbox
          params={params}
          compact={compact}
          editable={editable}
          onChange={onChange}
        />
      </div>
    );
  }

  if (action === 'random_boolean') {
    const parsedPercent = parseFiniteNumberDraft(displayedRandBoolPercent);
    let percentError: string | null = null;
    if (displayedRandBoolPercent.trim() === '' || parsedPercent === null) {
      percentError = 'Percent true must be a finite number between 0 and 100.';
    } else if (parsedPercent < 0 || parsedPercent > 100) {
      percentError = 'Percent true must be between 0 and 100.';
    }
    const clampedSliderValue =
      parsedPercent !== null && parsedPercent >= 0 && parsedPercent <= 100
        ? parsedPercent
        : (params?.percent_true ?? 50);
    const formatPct = (n: number) => String(Math.round(n * 100) / 100);
    const summaryText =
      percentError === null && parsedPercent !== null
        ? `${formatPct(parsedPercent)}% true / ${formatPct(100 - parsedPercent)}% false`
        : 'Enter 0–100';

    return (
      <div className={compact ? 'space-y-2' : 'space-y-3'}>
        {!compact && (
          <div className="flex items-start gap-2 rounded-lg border border-emerald-200/80 bg-emerald-50/60 px-3 py-2 text-xs text-emerald-900">
            <span aria-hidden="true" className="mt-0.5 text-emerald-600">
              ✓
            </span>
            <span>Data-free generator permitted on sensitive lower-env columns.</span>
          </div>
        )}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor={randBoolInputId} className={labelClass}>
              Percent true
            </label>
            <span className="text-[11px] font-medium text-slate-500">{summaryText}</span>
          </div>
          <div className="flex items-center gap-3">
            <input
              id={randBoolSliderId}
              aria-label="Percent true slider"
              type="range"
              min={0}
              max={100}
              step={1}
              disabled={!editable}
              value={clampedSliderValue}
              onChange={(e) => {
                const next = Number(e.target.value);
                setRandBoolPercentDraft(null);
                if (Number.isFinite(next) && next !== params?.percent_true) {
                  onChange({
                    ...params,
                    percent_true: next,
                  });
                }
              }}
              className="flex-1 cursor-pointer accent-primary disabled:cursor-not-allowed disabled:opacity-50"
            />
            <div className="flex w-24 items-center gap-1">
              <TextInput
                id={randBoolInputId}
                disabled={!editable}
                invalid={Boolean(percentError)}
                aria-describedby={percentError ? randBoolPercentErrorId : undefined}
                type="number"
                min={0}
                max={100}
                step="any"
                placeholder="50"
                value={displayedRandBoolPercent}
                onChange={(e) => {
                  const raw = e.target.value;
                  setRandBoolPercentDraft({ source: fullDraftSourceKey, value: raw });
                  const parsed = parseFiniteNumberDraft(raw);
                  if (
                    parsed !== null &&
                    parsed >= 0 &&
                    parsed <= 100 &&
                    parsed !== params?.percent_true
                  ) {
                    onChange({
                      ...params,
                      percent_true: parsed,
                    });
                  }
                }}
                onBlur={() => {
                  const parsed = parseFiniteNumberDraft(displayedRandBoolPercent);
                  if (parsed !== null && parsed >= 0 && parsed <= 100) {
                    setRandBoolPercentDraft(null);
                    if (parsed !== params?.percent_true) {
                      onChange({
                        ...params,
                        percent_true: parsed,
                      });
                    }
                  }
                }}
                className={
                  compact
                    ? 'w-full rounded-md bg-white px-1.5 py-1 text-right font-mono text-[11px]'
                    : 'w-full rounded-md bg-white px-2 py-1 text-right font-mono text-xs'
                }
              />
              <span className="text-xs font-mono text-slate-500">%</span>
            </div>
          </div>
          {!compact && (
            <div className="flex justify-between pr-28 text-[11px] text-slate-400">
              <span>0%</span>
              <span>50%</span>
              <span>100%</span>
            </div>
          )}
          <FieldError id={randBoolPercentErrorId} error={percentError} live="polite" />
        </div>
        <ConsistentControlSection
          action="random_boolean"
          params={params}
          compact={compact}
          compactLabel="Consistent (keyed)"
          fullLabel="Consistent output (keyed)"
          tableColumns={tableColumns}
          currentColumnName={currentColumnName}
          editable={editable}
          onChange={onChange}
        />
        <PreserveNullsCheckbox
          params={params}
          compact={compact}
          editable={editable}
          onChange={onChange}
        />
      </div>
    );
  }

  if (action === 'random_timestamp') {
    const boundsError = validateRandomTimestampBounds(displayedRandTsStart, displayedRandTsEnd);
    const tsInputClass = compact
      ? 'mt-1 w-full rounded-md bg-white px-1.5 py-1 text-[11px] font-mono'
      : 'mt-1 w-full rounded-md px-2 py-1.5 text-[11px] font-mono';

    return (
      <div className={compact ? 'space-y-2' : 'space-y-3'}>
        {!compact && (
          <div className="flex items-start gap-2 rounded-lg border border-emerald-200/80 bg-emerald-50/60 px-3 py-2 text-xs text-emerald-900">
            <span aria-hidden="true" className="mt-0.5 text-emerald-600">
              ✓
            </span>
            <span>Data-free generator permitted on sensitive lower-env columns.</span>
          </div>
        )}
        <div className="space-y-1">
          <div className="grid grid-cols-2 gap-2">
            <label className={labelClass}>
              Start (inclusive)
              <TextInput
                disabled={!editable}
                invalid={Boolean(boundsError)}
                aria-describedby={boundsError ? randTsBoundsErrorId : undefined}
                type="text"
                placeholder="2024-01-01T00:00:00Z"
                value={displayedRandTsStart}
                onChange={(e) => {
                  const raw = e.target.value;
                  setRandTsStartDraft({ source: fullDraftSourceKey, value: raw });
                  const trimmed = raw.trim();
                  if (trimmed.length > 0 && trimmed !== params?.start_timestamp) {
                    onChange({
                      ...params,
                      start_timestamp: trimmed,
                    });
                  }
                }}
                onBlur={() => {
                  const trimmed = displayedRandTsStart.trim();
                  if (trimmed.length > 0) {
                    setRandTsStartDraft(null);
                    if (trimmed !== params?.start_timestamp) {
                      onChange({
                        ...params,
                        start_timestamp: trimmed,
                      });
                    }
                  }
                }}
                className={tsInputClass}
              />
            </label>
            <label className={labelClass}>
              End (exclusive)
              <TextInput
                disabled={!editable}
                invalid={Boolean(boundsError)}
                aria-describedby={boundsError ? randTsBoundsErrorId : undefined}
                type="text"
                placeholder="2026-01-01T00:00:00Z"
                value={displayedRandTsEnd}
                onChange={(e) => {
                  const raw = e.target.value;
                  setRandTsEndDraft({ source: fullDraftSourceKey, value: raw });
                  const trimmed = raw.trim();
                  if (trimmed.length > 0 && trimmed !== params?.end_timestamp) {
                    onChange({
                      ...params,
                      end_timestamp: trimmed,
                    });
                  }
                }}
                onBlur={() => {
                  const trimmed = displayedRandTsEnd.trim();
                  if (trimmed.length > 0) {
                    setRandTsEndDraft(null);
                    if (trimmed !== params?.end_timestamp) {
                      onChange({
                        ...params,
                        end_timestamp: trimmed,
                      });
                    }
                  }
                }}
                className={tsInputClass}
              />
            </label>
          </div>
          <FieldError id={randTsBoundsErrorId} error={boundsError} live="polite" />
        </div>
        {!compact && (
          <p className="text-[11px] text-slate-500 leading-snug">
            Auto-adapts to Date, Time, or Timestamp column precision.
          </p>
        )}
        <ConsistentControlSection
          action="random_timestamp"
          params={params}
          compact={compact}
          compactLabel="Consistent (keyed)"
          fullLabel="Consistent output (keyed)"
          tableColumns={tableColumns}
          currentColumnName={currentColumnName}
          editable={editable}
          onChange={onChange}
        />
        <PreserveNullsCheckbox
          params={params}
          compact={compact}
          editable={editable}
          onChange={onChange}
        />
      </div>
    );
  }

  if (action === 'event_timestamps') {
    const trimmedGroup = displayedSequenceGroup.trim();
    const sequenceGroupError = trimmedGroup ? validateSequenceGroupName(trimmedGroup) : null;
    const sequenceGroupErrorId = `${editorIdPrefix}-sequence-group-error`;
    const sequenceGroupDatalistId = `${editorIdPrefix}-sequence-group-list`;

    const trimmedOrder = displayedSequenceOrder.trim();
    const parsedOrder = parseIntegerDraft(displayedSequenceOrder);
    const sequenceOrderError =
      trimmedOrder !== '' && (parsedOrder === null || parsedOrder < 1 || parsedOrder > 65535)
        ? 'Stage order must be a whole number between 1 and 65535.'
        : null;
    const sequenceOrderErrorId = `${editorIdPrefix}-sequence-order-error`;
    const pairingWarningId = `${editorIdPrefix}-sequence-pairing-warning`;
    const duplicateOrderConflictId = `${editorIdPrefix}-duplicate-order-conflict`;

    const hasGroup = trimmedGroup.length > 0;
    const hasOrder = trimmedOrder.length > 0;
    const pairingWarning =
      hasGroup && !hasOrder
        ? 'Enter a stage order (1, 2, 3…) to link this column into the sequence.'
        : !hasGroup && hasOrder
          ? 'Enter a sequence group name to link this stage with sibling columns.'
          : null;

    const existingSequenceGroups = Array.from(
      new Set(
        tableColumns
          .filter((col) => col.action === 'event_timestamps' && col.sequence_group?.trim())
          .map((col) => col.sequence_group!.trim()),
      ),
    ).sort();

    // Build ordered chain for the active sequence group
    const chainStages: { name: string; order: number; isCurrent: boolean }[] = [];
    if (hasGroup && !sequenceGroupError) {
      for (const col of tableColumns) {
        if (col.name === currentColumnName) continue;
        if (
          col.action === 'event_timestamps' &&
          col.sequence_group?.trim() === trimmedGroup &&
          col.sequence_order !== undefined &&
          col.sequence_order !== null
        ) {
          chainStages.push({
            name: col.name,
            order: col.sequence_order,
            isCurrent: false,
          });
        }
      }
      if (currentColumnName && parsedOrder !== null && parsedOrder >= 1) {
        chainStages.push({
          name: currentColumnName,
          order: parsedOrder,
          isCurrent: true,
        });
      }
      chainStages.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
    }

    const duplicateOrderConflict =
      parsedOrder !== null && chainStages.filter((s) => s.order === parsedOrder).length > 1;

    return (
      <div className={compact ? 'space-y-2' : 'space-y-3'}>
        {/* Sequence linking card */}
        <section
          aria-label="Sequence linking"
          data-testid="event-timestamps-sequence-section"
          className="space-y-2.5 rounded-lg border border-slate-200 bg-slate-50/50 p-3"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-slate-800">Sequence linking</span>
            <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700">
              Ordered Chain
            </span>
          </div>

          <div className={compact ? 'space-y-2' : 'grid grid-cols-1 gap-2.5 sm:grid-cols-3'}>
            <div className={compact ? undefined : 'sm:col-span-2'}>
              <label className={labelClass}>
                Sequence group
                <TextInput
                  disabled={!editable}
                  invalid={Boolean(sequenceGroupError)}
                  aria-describedby={mergeDescribedBy(
                    sequenceGroupError ? sequenceGroupErrorId : undefined,
                    pairingWarning ? pairingWarningId : undefined,
                  )}
                  list={existingSequenceGroups.length > 0 ? sequenceGroupDatalistId : undefined}
                  maxLength={64}
                  placeholder="e.g. encounter_flow"
                  value={displayedSequenceGroup}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setSequenceGroupDraft({ source: fullDraftSourceKey, value: raw });
                    const trimmed = raw.trim();
                    if (!trimmed) {
                      const next: TransformParams = { ...params };
                      delete next.sequence_group;
                      onChange(Object.keys(next).length > 0 ? next : null);
                      return;
                    }
                    if (validateSequenceGroupName(trimmed) === null) {
                      onChange({
                        ...params,
                        sequence_group: trimmed,
                      });
                    }
                  }}
                  onBlur={() => {
                    const trimmed = displayedSequenceGroup.trim();
                    if (!trimmed || validateSequenceGroupName(trimmed) === null) {
                      setSequenceGroupDraft(null);
                    }
                  }}
                  className={`${inputClass} font-mono`}
                />
              </label>
              {existingSequenceGroups.length > 0 && (
                <datalist id={sequenceGroupDatalistId}>
                  {existingSequenceGroups.map((group) => (
                    <option key={group} value={group} />
                  ))}
                </datalist>
              )}
              <FieldError
                id={sequenceGroupErrorId}
                error={sequenceGroupError}
                live="polite"
                compact={compact}
              />
            </div>

            <div>
              <label className={labelClass}>
                Stage order
                <TextInput
                  disabled={!editable}
                  invalid={Boolean(sequenceOrderError || duplicateOrderConflict)}
                  aria-describedby={mergeDescribedBy(
                    sequenceOrderError ? sequenceOrderErrorId : undefined,
                    duplicateOrderConflict ? duplicateOrderConflictId : undefined,
                    pairingWarning ? pairingWarningId : undefined,
                  )}
                  type="number"
                  min={1}
                  max={65535}
                  placeholder="1"
                  value={displayedSequenceOrder}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setSequenceOrderDraft({ source: fullDraftSourceKey, value: raw });
                    const trimmed = raw.trim();
                    if (!trimmed) {
                      const next: TransformParams = { ...params };
                      delete next.sequence_order;
                      onChange(Object.keys(next).length > 0 ? next : null);
                      return;
                    }
                    const parsed = parseIntegerDraft(trimmed);
                    if (parsed !== null && parsed >= 1 && parsed <= 65535) {
                      onChange({
                        ...params,
                        sequence_order: parsed,
                      });
                    }
                  }}
                  onBlur={() => {
                    const trimmed = displayedSequenceOrder.trim();
                    if (!trimmed) {
                      setSequenceOrderDraft(null);
                      return;
                    }
                    const parsed = parseIntegerDraft(trimmed);
                    if (parsed !== null && parsed >= 1 && parsed <= 65535) {
                      setSequenceOrderDraft(null);
                      if (parsed !== params?.sequence_order) {
                        onChange({
                          ...params,
                          sequence_order: parsed,
                        });
                      }
                    }
                  }}
                  className={`${inputClass} font-mono`}
                />
              </label>
              <FieldError
                id={sequenceOrderErrorId}
                error={sequenceOrderError}
                live="polite"
                compact={compact}
              />
            </div>
          </div>

          <LiveStatusRegion
            id={pairingWarningId}
            message={pairingWarning}
            tone="warning"
            variant="inline"
            className="text-[11px] font-medium text-amber-800"
          />

          {duplicateOrderConflict && (
            <FieldError id={duplicateOrderConflictId} live="alert">
              Stage order {parsedOrder} is already used by another column in{' '}
              <code className="font-mono">{trimmedGroup}</code>. Each stage must have a unique
              order.
            </FieldError>
          )}

          {chainStages.length > 0 && (
            <div
              data-testid="event-timestamps-ordered-chain"
              className="flex flex-wrap items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-2 text-[11px]"
            >
              {chainStages.map((stage, idx) => (
                <span
                  key={`${stage.order}-${stage.name}`}
                  className="inline-flex items-center gap-1.5"
                >
                  {idx > 0 && (
                    <span className="text-slate-400" aria-hidden="true">
                      →
                    </span>
                  )}
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono ${
                      stage.isCurrent
                        ? 'border border-indigo-200 bg-indigo-50 font-semibold text-indigo-800'
                        : 'text-slate-600'
                    }`}
                  >
                    {stage.order}. {stage.name}
                  </span>
                </span>
              ))}
            </div>
          )}
        </section>

        {/* Partitioning card */}
        {showPartitionControls && (
          <section
            aria-label="Partitioning"
            data-testid="event-timestamps-partitioning-section"
            className="space-y-2.5 rounded-lg border border-slate-200 bg-slate-50/50 p-3"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-800">
                Partitioning (Pass 1 profiling)
              </span>
              <span className="text-[10px] font-medium text-slate-500">Optional</span>
            </div>

            <PartitionByField
              selectedColumns={selectedPartitionBy}
              tableColumns={tableColumns}
              currentColumnName={currentColumnName}
              editable={editable}
              selectId={`${editorIdPrefix}-partition-by-add`}
              labelClassName={labelClass}
              selectClassName={selectClass}
              getColumnBlockReason={(columnName, column) =>
                getEventTimestampsPartitionColumnBlockReason({
                  columnName,
                  column,
                  currentColumnName,
                  environment,
                })
              }
              formatOptionLabel={(col) =>
                `${col.name}${col.action ? ` (${col.action})` : ''}${col.dataType ? ` · ${col.dataType}` : ''}`
              }
              errorTestId="event-timestamps-partition-by-error"
              renderHint={(excludedPartitionColumnCount, hintId) =>
                excludedPartitionColumnCount > 0 ? (
                  <p
                    id={hintId}
                    data-testid="event-timestamps-partition-by-hint"
                    className="text-[11px] text-slate-500"
                  >
                    Only included <code className="font-mono">keep</code> or{' '}
                    <code className="font-mono">categorical</code> columns are eligible
                    {environment === 'lower-env' ? (
                      <>
                        ; sensitive columns are excluded in{' '}
                        <code className="font-mono">lower-env</code>
                      </>
                    ) : null}
                    .
                  </p>
                ) : null
              }
              onAddColumn={handleAddPartitionColumn}
              onRemoveColumn={handleRemovePartitionColumn}
            />

            <MaxPartitionsField
              value={displayedMaxPartitions}
              persistedValue={params?.max_partitions}
              editable={editable}
              errorId={`${editorIdPrefix}-max-partitions-error`}
              labelClassName={labelClass}
              inputClassName={inputClass}
              onDraftChange={handleMaxPartitionsDraftChange}
              onDraftClear={handleMaxPartitionsDraftClear}
              onCommit={handleMaxPartitionsCommit}
            />

            {selectedPartitionBy.length > 0 && partitionSummary && (
              <PartitionCardinalityPreview
                summary={partitionSummary}
                heading="Observed partitions"
                localizedCounts
                showGroupSizes={false}
                surface="white"
              />
            )}
          </section>
        )}

        {/* Determinism & nulls card */}
        <section
          aria-label="Determinism and nulls"
          className="space-y-2 rounded-lg border border-slate-200 bg-slate-50/50 p-3"
        >
          <span className="block text-xs font-semibold text-slate-800">
            Determinism &amp; nulls
          </span>
          <ConsistentControlSection
            action="event_timestamps"
            params={params}
            compact={compact}
            compactLabel="Consistent per entity"
            fullLabel="Consistent per entity (keyed deterministic)"
            tableColumns={tableColumns}
            currentColumnName={currentColumnName}
            editable={editable}
            onChange={onChange}
          />
          <PreserveNullsCheckbox
            params={params}
            compact={compact}
            editable={editable}
            onChange={onChange}
          />
        </section>

        {!compact && (
          <p className="text-[11px] text-slate-500 leading-snug">
            Pass 1 profiles bounded empirical timestamp &amp; inter-stage duration histograms; Pass
            2 resamples monotonically ordered synthetic event timestamps without copying real rows.
          </p>
        )}
      </div>
    );
  }

  return null;
}
