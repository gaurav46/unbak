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
  defaultCustomCategories,
  FAKE_KINDS,
  formatFakeKind,
  SIMPLE_CAST_TYPES,
  validateFindAndReplaceParams,
  validateRandomTimestampBounds,
  validateSequenceGroupName,
} from '../lib/transformParams';
import {
  DEFAULT_CATEGORICAL_DP_EPSILON,
  DEFAULT_CATEGORICAL_DP_MIN_CATEGORY_COUNT,
  getEventTimestampsPartitionColumnBlockReason,
  MAX_CATEGORICAL_DP_EPSILON,
  MAX_CATEGORICAL_DP_MIN_CATEGORY_COUNT,
  MAX_LOWER_ENV_CATEGORICAL_DP_EPSILON,
  MIN_CATEGORICAL_DP_EPSILON,
  MIN_CATEGORICAL_DP_MIN_CATEGORY_COUNT,
  MIN_LOWER_ENV_CATEGORICAL_DP_MIN_CATEGORY_COUNT,
} from '../lib/lowerEnvGuardrails';
import { useDismissFocusRestore, useListRemovalFocus } from '../lib/useDismissFocusRestore';
import {
  Checkbox,
  FieldError,
  FormField,
  Select,
  Switch,
  TextInput,
  mergeDescribedBy,
} from './FormControls';
import { LiveStatusRegion } from './LiveStatusRegion';
import { QueryBackedSelect, type PickerQueryStatus } from './PickerQueryState';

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

type LeafNumericDraftKey =
  | 'keepLastDraft'
  | 'maxDaysDraft'
  | 'bucketWidthDraft'
  | 'precisionDraft'
  | 'scaleDraft'
  | 'fixedLenDraft'
  | 'noiseScaleDraft'
  | 'noiseMinDraft'
  | 'noiseMaxDraft'
  | 'maxCategoriesDraft'
  | 'maxPartitionsDraft'
  | 'continuousEpsilonDraft'
  | 'continuousMinPartitionSizeDraft'
  | 'continuousMinDraft'
  | 'continuousMaxDraft'
  | 'dpEpsilonDraft'
  | 'dpMinCategoryCountDraft'
  | 'seqStartDraft'
  | 'seqStepDraft'
  | 'randMinDraft'
  | 'randMaxDraft'
  | 'randTsStartDraft'
  | 'randTsEndDraft'
  | 'sequenceGroupDraft'
  | 'sequenceOrderDraft';

interface LeafDraftState {
  numeric: Partial<Record<LeafNumericDraftKey, NumericDraft>>;
  categoryWeightDrafts: IndexedDraftMap | null;
}

const EMPTY_LEAF_DRAFT_STATE: LeafDraftState = {
  numeric: {},
  categoryWeightDrafts: null,
};

function parseIntegerDraft(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isNaN(parsed) ? null : parsed;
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
  label: string;
  emptyOptionLabel: string;
  placeholder: string;
  value: string | null | undefined;
  tokenizationKeys: readonly SecretRef[];
  canReadKeys: boolean;
  keysQueryStatus?: PickerQueryStatus;
  editable: boolean;
  compact?: boolean;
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
  label,
  emptyOptionLabel,
  placeholder,
  value,
  tokenizationKeys,
  canReadKeys,
  keysQueryStatus,
  editable,
  compact = false,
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
  const hasKeysQueryError = Boolean(!keysQueryStatus?.isLoading && keysQueryStatus?.error);
  const errorBannerId = hasKeysQueryError ? `${controlId}-error` : undefined;
  const describedBy = mergeDescribedBy(ariaDescribedBy, hasHint && hintId);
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
          aria-describedby={describedBy}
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
              aria-describedby={fallbackDescribedBy}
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
          aria-describedby={describedBy}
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
  /** Optional extra content rendered inside the `fake` section (e.g., top-level link group controls). */
  extraFakeContent?: ReactNode;
  /** Optional extra content rendered inside the `continuous` section (e.g., top-level link group controls). */
  extraContinuousContent?: ReactNode;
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
  randTsStartDraft: NumericDraft | null;
  randTsEndDraft: NumericDraft | null;
  sequenceGroupDraft: NumericDraft | null;
  sequenceOrderDraft: NumericDraft | null;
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
  randTsStartDraft,
  randTsEndDraft,
  sequenceGroupDraft,
  sequenceOrderDraft,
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
      const parsed = parseIntegerDraft(trimmed);
      if (parsed !== null && parsed >= 1 && parsed <= 10000) {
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
        if (parsed !== null && parsed >= 0.1 && parsed <= 10.0 && parsed !== params?.epsilon) {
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
        const parsed = parseIntegerDraft(trimmed);
        if (
          parsed !== null &&
          parsed >= 2 &&
          parsed <= 10000 &&
          parsed !== params?.min_partition_size
        ) {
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
  extraFakeContent,
  extraContinuousContent,
  flushRef,
  tableColumns = [],
  currentColumnName,
  partitionSummary = null,
  continuousSummary = null,
  dpSummary = null,
}: LeafTransformParamsEditorProps) {
  const [drafts, setDrafts] = useState<LeafDraftState>(EMPTY_LEAF_DRAFT_STATE);
  const setNumericDraft = (key: LeafNumericDraftKey, value: NumericDraft | null) => {
    setDrafts((prev) => {
      if (value === null) {
        if (!(key in prev.numeric)) return prev;
        const nextNumeric = { ...prev.numeric };
        delete nextNumeric[key];
        return { ...prev, numeric: nextNumeric };
      }
      return { ...prev, numeric: { ...prev.numeric, [key]: value } };
    });
  };
  const setCategoryWeightDrafts = (
    updater: IndexedDraftMap | null | ((prev: IndexedDraftMap | null) => IndexedDraftMap | null),
  ) => {
    setDrafts((prev) => ({
      ...prev,
      categoryWeightDrafts:
        typeof updater === 'function' ? updater(prev.categoryWeightDrafts) : updater,
    }));
  };
  const editorIdPrefix = useId();
  const noiseModeLabelId = useId();
  const noiseBoundsErrorId = useId();
  const seqErrorId = useId();
  const randBoundsErrorId = useId();
  const randTsBoundsErrorId = useId();
  const noiseModeRadioRefs = useRef<Map<NoiseMode, HTMLButtonElement>>(new Map());
  const firstCategoryValueInputRef = useRef<HTMLInputElement | null>(null);
  const addCategoryValueBtnRef = useRef<HTMLButtonElement | null>(null);
  const partitionAddSelectRef = useRef<HTMLSelectElement | null>(null);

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
  const { armRemovalFocus: armPartitionRemovalFocus, getItemRef: getPartitionRemoveBtnRef } =
    useListRemovalFocus({
      itemCount: selectedPartitionBy.length,
      fallbackRef: partitionAddSelectRef,
      fallbackToMainContent: false,
    });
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

  const displayedDraftOr = (key: LeafNumericDraftKey, fallback: string): string => {
    const draft = drafts.numeric[key];
    return draft && draft.source === fullDraftSourceKey ? draft.value : fallback;
  };

  const displayedKeepLast = displayedDraftOr(
    'keepLastDraft',
    params?.keep_last !== undefined && params?.keep_last !== null ? String(params.keep_last) : '',
  );
  const displayedMaxDays = displayedDraftOr(
    'maxDaysDraft',
    params?.max_days !== undefined && params?.max_days !== null ? String(params.max_days) : '',
  );
  const displayedBucketWidth = displayedDraftOr('bucketWidthDraft', String(currentBucketWidth));
  const displayedPrecision = displayedDraftOr('precisionDraft', String(currentDecimal.precision));
  const displayedScale = displayedDraftOr('scaleDraft', String(currentDecimal.scale));
  const displayedFixedLen = displayedDraftOr('fixedLenDraft', String(currentFixedLen));
  const displayedNoiseScale = displayedDraftOr(
    'noiseScaleDraft',
    params?.scale !== undefined && params?.scale !== null ? String(params.scale) : '',
  );
  const displayedNoiseMin = displayedDraftOr(
    'noiseMinDraft',
    params?.min !== undefined && params?.min !== null ? String(params.min) : '',
  );
  const displayedNoiseMax = displayedDraftOr(
    'noiseMaxDraft',
    params?.max !== undefined && params?.max !== null ? String(params.max) : '',
  );
  const displayedMaxCategories = displayedDraftOr(
    'maxCategoriesDraft',
    params?.max_categories !== undefined && params?.max_categories !== null
      ? String(params.max_categories)
      : '',
  );
  const displayedMaxPartitions = displayedDraftOr(
    'maxPartitionsDraft',
    params?.max_partitions !== undefined && params?.max_partitions !== null
      ? String(params.max_partitions)
      : '',
  );
  const displayedContinuousEpsilon = displayedDraftOr(
    'continuousEpsilonDraft',
    params?.epsilon !== undefined && params?.epsilon !== null ? String(params.epsilon) : '',
  );
  const displayedContinuousMinPartitionSize = displayedDraftOr(
    'continuousMinPartitionSizeDraft',
    params?.min_partition_size !== undefined && params?.min_partition_size !== null
      ? String(params.min_partition_size)
      : '',
  );
  const displayedContinuousMin = displayedDraftOr(
    'continuousMinDraft',
    params?.min !== undefined && params?.min !== null ? String(params.min) : '',
  );
  const displayedContinuousMax = displayedDraftOr(
    'continuousMaxDraft',
    params?.max !== undefined && params?.max !== null ? String(params.max) : '',
  );
  const displayedDpEpsilon = displayedDraftOr(
    'dpEpsilonDraft',
    params?.dp_epsilon !== undefined && params?.dp_epsilon !== null
      ? String(params.dp_epsilon)
      : '',
  );
  const displayedDpMinCategoryCount = displayedDraftOr(
    'dpMinCategoryCountDraft',
    params?.dp_min_category_count !== undefined && params?.dp_min_category_count !== null
      ? String(params.dp_min_category_count)
      : '',
  );
  const activeCategoryWeightDrafts =
    drafts.categoryWeightDrafts && drafts.categoryWeightDrafts.source === fullDraftSourceKey
      ? drafts.categoryWeightDrafts.values
      : null;
  const displayedSeqStart = displayedDraftOr(
    'seqStartDraft',
    params?.start !== undefined && params?.start !== null ? String(params.start) : '0',
  );
  const displayedSeqStep = displayedDraftOr(
    'seqStepDraft',
    params?.step !== undefined && params?.step !== null ? String(params.step) : '1',
  );
  const displayedRandMin = displayedDraftOr(
    'randMinDraft',
    params?.min !== undefined && params?.min !== null ? String(params.min) : '',
  );
  const displayedRandMax = displayedDraftOr(
    'randMaxDraft',
    params?.max !== undefined && params?.max !== null ? String(params.max) : '',
  );
  const displayedRandTsStart = displayedDraftOr('randTsStartDraft', params?.start_timestamp ?? '');
  const displayedRandTsEnd = displayedDraftOr('randTsEndDraft', params?.end_timestamp ?? '');
  const displayedSequenceGroup = displayedDraftOr(
    'sequenceGroupDraft',
    params?.sequence_group ?? '',
  );
  const displayedSequenceOrder = displayedDraftOr(
    'sequenceOrderDraft',
    params?.sequence_order !== undefined && params?.sequence_order !== null
      ? String(params.sequence_order)
      : '',
  );

  useEffect(() => {
    if (!flushRef) return;
    flushRef.current = () => {
      const n = drafts.numeric;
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
        keepLastDraft: n.keepLastDraft ?? null,
        maxDaysDraft: n.maxDaysDraft ?? null,
        bucketWidthDraft: n.bucketWidthDraft ?? null,
        precisionDraft: n.precisionDraft ?? null,
        scaleDraft: n.scaleDraft ?? null,
        fixedLenDraft: n.fixedLenDraft ?? null,
        noiseScaleDraft: n.noiseScaleDraft ?? null,
        noiseMinDraft: n.noiseMinDraft ?? null,
        noiseMaxDraft: n.noiseMaxDraft ?? null,
        maxCategoriesDraft: n.maxCategoriesDraft ?? null,
        maxPartitionsDraft: n.maxPartitionsDraft ?? null,
        dpEpsilonDraft: n.dpEpsilonDraft ?? null,
        dpMinCategoryCountDraft: n.dpMinCategoryCountDraft ?? null,
        continuousEpsilonDraft: n.continuousEpsilonDraft ?? null,
        continuousMinPartitionSizeDraft: n.continuousMinPartitionSizeDraft ?? null,
        continuousMinDraft: n.continuousMinDraft ?? null,
        continuousMaxDraft: n.continuousMaxDraft ?? null,
        seqStartDraft: n.seqStartDraft ?? null,
        seqStepDraft: n.seqStepDraft ?? null,
        randMinDraft: n.randMinDraft ?? null,
        randMaxDraft: n.randMaxDraft ?? null,
        randTsStartDraft: n.randTsStartDraft ?? null,
        randTsEndDraft: n.randTsEndDraft ?? null,
        sequenceGroupDraft: n.sequenceGroupDraft ?? null,
        sequenceOrderDraft: n.sequenceOrderDraft ?? null,
      });

      setDrafts(EMPTY_LEAF_DRAFT_STATE);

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
    drafts,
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
          setNumericDraft('keepLastDraft', { source: fullDraftSourceKey, value: raw });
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
          setNumericDraft('keepLastDraft', null);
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

  if (action === 'fake') {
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
                if (compact && !nextKind && !params?.link_group) {
                  onChange(null);
                  return;
                }
                onChange({
                  ...params,
                  kind: nextKind,
                });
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
        {extraFakeContent}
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
          setNumericDraft('maxDaysDraft', { source: fullDraftSourceKey, value: raw });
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
          setNumericDraft('maxDaysDraft', null);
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
          setNumericDraft('bucketWidthDraft', { source: fullDraftSourceKey, value: raw });
          const trimmed = raw.trim();
          if (!/^\d+$/.test(trimmed)) return;
          const parsed = Number.parseInt(trimmed, 10);
          if (parsed >= 2 && parsed !== currentBucketWidth) {
            onChange({ mode: { bucket: parsed } });
          }
        }}
        onBlur={() => {
          const parsed = parseIntegerDraft(displayedBucketWidth);
          setNumericDraft('bucketWidthDraft', null);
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
                  setNumericDraft('precisionDraft', { source: fullDraftSourceKey, value: raw });
                  const trimmed = raw.trim();
                  if (!/^\d+$/.test(trimmed)) return;
                  const parsed = Number.parseInt(trimmed, 10);
                  if (parsed >= 1 && parsed <= 38 && parsed !== currentDecimal.precision) {
                    const nextScale = Math.min(currentDecimal.scale, parsed);
                    if (nextScale !== currentDecimal.scale) {
                      setNumericDraft('scaleDraft', null);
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
                  setNumericDraft('precisionDraft', null);
                  if (parsed === null) return;
                  const clamped = Math.min(38, Math.max(1, parsed));
                  const nextScale = Math.min(currentDecimal.scale, clamped);
                  if (nextScale !== currentDecimal.scale) {
                    setNumericDraft('scaleDraft', null);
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
                  setNumericDraft('scaleDraft', { source: fullDraftSourceKey, value: raw });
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
                  setNumericDraft('scaleDraft', null);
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
                setNumericDraft('fixedLenDraft', { source: fullDraftSourceKey, value: raw });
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
                setNumericDraft('fixedLenDraft', null);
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
    const noiseScaleDraft = drafts.numeric.noiseScaleDraft ?? null;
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
          setNumericDraft('noiseScaleDraft', { source: fullDraftSourceKey, value: raw });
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
            setNumericDraft('noiseScaleDraft', null);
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
          setNumericDraft('noiseMinDraft', { source: fullDraftSourceKey, value: raw });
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
          setNumericDraft('noiseMinDraft', null);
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
          setNumericDraft('noiseMaxDraft', { source: fullDraftSourceKey, value: raw });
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
          setNumericDraft('noiseMaxDraft', null);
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
            {noiseScaleError && (
              <p
                id={compactNoiseScaleErrorId}
                role="alert"
                className="mt-1 text-[11px] font-medium text-rose-700"
              >
                {noiseScaleError}
              </p>
            )}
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

    const trimmedMaxPartitions = displayedMaxPartitions.trim();
    const parsedMaxPartitions = parseIntegerDraft(displayedMaxPartitions);
    const maxPartitionsError =
      trimmedMaxPartitions !== '' &&
      (parsedMaxPartitions === null || parsedMaxPartitions < 1 || parsedMaxPartitions > 10000)
        ? 'Max partitions must be a whole number between 1 and 10000.'
        : null;
    const maxPartitionsErrorId = `${editorIdPrefix}-max-partitions-error`;
    const partitionSelectId = `${editorIdPrefix}-partition-by-add`;

    const selectedPartitionSet = new Set(selectedPartitionBy);
    const eligiblePartitionColumns = tableColumns.filter(
      (col) =>
        col.name !== currentColumnName &&
        !selectedPartitionSet.has(col.name) &&
        (col.action === undefined || col.action === 'keep' || col.action === 'categorical'),
    );

    const handleAddPartitionColumn = (colName: string) => {
      const trimmed = colName.trim();
      if (!trimmed || selectedPartitionSet.has(trimmed)) return;
      onChange({
        ...params,
        partition_by: [...selectedPartitionBy, trimmed],
      });
    };

    const handleRemovePartitionColumn = (colName: string, index: number) => {
      armPartitionRemovalFocus(index);
      const remaining = selectedPartitionBy.filter((c) => c !== colName);
      const next: TransformParams = { ...params };
      if (remaining.length > 0) {
        next.partition_by = remaining;
      } else {
        delete next.partition_by;
      }
      onChange(Object.keys(next).length > 0 ? next : null);
    };

    const showPartitionControls = tableColumns.length > 0 || selectedPartitionBy.length > 0;
    const partitionRatio =
      partitionSummary && partitionSummary.max_partitions > 0
        ? partitionSummary.observed_partitions / partitionSummary.max_partitions
        : 0;
    const isNearPartitionCap = partitionSummary !== null && partitionRatio >= 0.8;
    const partitionPercent = Math.min(100, Math.round(partitionRatio * 100));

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
      setNumericDraft('dpEpsilonDraft', null);
      setNumericDraft('dpMinCategoryCountDraft', null);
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
                      setNumericDraft('dpEpsilonDraft', { source: fullDraftSourceKey, value: raw });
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
                        setNumericDraft('dpEpsilonDraft', null);
                        return;
                      }
                      const parsed = Number(trimmed);
                      if (
                        Number.isFinite(parsed) &&
                        parsed >= MIN_CATEGORICAL_DP_EPSILON &&
                        parsed <= MAX_CATEGORICAL_DP_EPSILON
                      ) {
                        setNumericDraft('dpEpsilonDraft', null);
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
                {dpEpsilonError && (
                  <p
                    id={dpEpsilonErrorId}
                    role="alert"
                    className="mt-1 text-[11px] font-medium text-rose-700"
                  >
                    {dpEpsilonError}
                  </p>
                )}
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
                      setNumericDraft('dpMinCategoryCountDraft', {
                        source: fullDraftSourceKey,
                        value: raw,
                      });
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
                        setNumericDraft('dpMinCategoryCountDraft', null);
                        return;
                      }
                      const parsed = parseIntegerDraft(trimmed);
                      if (
                        parsed !== null &&
                        parsed >= MIN_CATEGORICAL_DP_MIN_CATEGORY_COUNT &&
                        parsed <= MAX_CATEGORICAL_DP_MIN_CATEGORY_COUNT
                      ) {
                        setNumericDraft('dpMinCategoryCountDraft', null);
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
                {dpMinCountError && (
                  <p
                    id={dpMinCountErrorId}
                    role="alert"
                    className="mt-1 text-[11px] font-medium text-rose-700"
                  >
                    {dpMinCountError}
                  </p>
                )}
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
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={partitionSelectId} className={labelClass}>
                Partition by
              </label>
              <span className="text-[10px] font-medium text-slate-500">Optional</span>
            </div>

            {selectedPartitionBy.length > 0 && (
              <div
                className="flex flex-wrap items-center gap-1.5"
                role="list"
                aria-label="Selected partition columns"
              >
                {selectedPartitionBy.map((colName, index) => (
                  <span
                    key={colName}
                    role="listitem"
                    className="inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-xs font-medium text-indigo-800"
                  >
                    <span className="font-mono text-[11px]">{colName}</span>
                    {editable && (
                      <button
                        ref={getPartitionRemoveBtnRef(index)}
                        type="button"
                        onClick={() => handleRemovePartitionColumn(colName, index)}
                        aria-label={`Remove partition column ${colName}`}
                        className="ml-0.5 inline-flex h-4 w-4 items-center justify-center rounded text-indigo-600 hover:bg-indigo-100 hover:text-indigo-900 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-indigo-500"
                      >
                        ×
                      </button>
                    )}
                  </span>
                ))}
              </div>
            )}

            <Select
              ref={partitionAddSelectRef}
              id={partitionSelectId}
              disabled={!editable || eligiblePartitionColumns.length === 0}
              value=""
              onChange={(e) => {
                if (e.target.value) {
                  handleAddPartitionColumn(e.target.value);
                }
              }}
              className={selectClass}
            >
              <option value="">
                {eligiblePartitionColumns.length > 0
                  ? '+ Add column…'
                  : 'No additional eligible columns'}
              </option>
              {eligiblePartitionColumns.map((col) => (
                <option key={col.name} value={col.name}>
                  {col.name}
                  {col.action === undefined ? ' (hidden)' : ` (${col.action})`}
                  {col.dataType ? ` · ${col.dataType}` : ''}
                </option>
              ))}
            </Select>
            <p className="text-[11px] text-slate-500 leading-snug">
              Resamples within each unique tuple of sibling Keep, Categorical, or hidden columns.
            </p>
          </div>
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
                  setNumericDraft('maxCategoriesDraft', { source: fullDraftSourceKey, value: raw });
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
                    setNumericDraft('maxCategoriesDraft', null);
                    return;
                  }
                  const parsed = parseIntegerDraft(trimmed);
                  if (parsed !== null && parsed >= 1 && parsed <= 100000) {
                    setNumericDraft('maxCategoriesDraft', null);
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
            {maxCategoriesError && (
              <p
                id={maxCategoriesErrorId}
                role="alert"
                className="mt-1 text-[11px] font-medium text-rose-700"
              >
                {maxCategoriesError}
              </p>
            )}
          </div>

          <div>
            <label className={labelClass}>
              Max partitions
              <TextInput
                disabled={!editable}
                invalid={Boolean(maxPartitionsError)}
                aria-describedby={maxPartitionsError ? maxPartitionsErrorId : undefined}
                type="number"
                min={1}
                max={10000}
                placeholder="1024"
                value={displayedMaxPartitions}
                onChange={(e) => {
                  const raw = e.target.value;
                  setNumericDraft('maxPartitionsDraft', { source: fullDraftSourceKey, value: raw });
                  const trimmed = raw.trim();
                  if (!trimmed) {
                    const next: TransformParams = { ...params };
                    delete next.max_partitions;
                    onChange(Object.keys(next).length > 0 ? next : null);
                    return;
                  }
                  const parsed = parseIntegerDraft(trimmed);
                  if (parsed !== null && parsed >= 1 && parsed <= 10000) {
                    onChange({
                      ...params,
                      max_partitions: parsed,
                    });
                  }
                }}
                onBlur={() => {
                  const trimmed = displayedMaxPartitions.trim();
                  if (!trimmed) {
                    setNumericDraft('maxPartitionsDraft', null);
                    return;
                  }
                  const parsed = parseIntegerDraft(trimmed);
                  if (parsed !== null && parsed >= 1 && parsed <= 10000) {
                    setNumericDraft('maxPartitionsDraft', null);
                    if (parsed !== params?.max_partitions) {
                      onChange({
                        ...params,
                        max_partitions: parsed,
                      });
                    }
                  }
                }}
                className={inputClass}
              />
            </label>
            {maxPartitionsError && (
              <p
                id={maxPartitionsErrorId}
                role="alert"
                className="mt-1 text-[11px] font-medium text-rose-700"
              >
                {maxPartitionsError}
              </p>
            )}
          </div>
        </div>

        {selectedPartitionBy.length > 0 && partitionSummary && (
          <div
            data-testid="partition-cardinality-preview"
            className={`rounded-md border p-2.5 text-xs ${
              isNearPartitionCap
                ? 'border-amber-300 bg-amber-50/80 text-amber-950'
                : 'border-slate-200 bg-slate-50 text-slate-800'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-[11px] tracking-tight">
                Partition cardinality preview
              </span>
              <span
                className={`rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${
                  isNearPartitionCap
                    ? 'bg-amber-100 text-amber-900'
                    : 'bg-slate-200/70 text-slate-700'
                }`}
              >
                {partitionSummary.observed_partitions} / {partitionSummary.max_partitions}
              </span>
            </div>
            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
              <div
                className={`h-full rounded-full transition-all ${
                  isNearPartitionCap ? 'bg-amber-500' : 'bg-indigo-500'
                }`}
                style={{ width: `${partitionPercent}%` }}
              />
            </div>
            <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
              <div className="flex items-center justify-between gap-1">
                <dt className="text-slate-500">Largest group</dt>
                <dd className="font-mono font-medium tabular-nums">
                  {partitionSummary.largest_group_size}{' '}
                  {partitionSummary.largest_group_size === 1 ? 'row' : 'rows'}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-1">
                <dt className="text-slate-500">Smallest group</dt>
                <dd className="font-mono font-medium tabular-nums">
                  {partitionSummary.smallest_group_size}{' '}
                  {partitionSummary.smallest_group_size === 1 ? 'row' : 'rows'}
                </dd>
              </div>
            </dl>
            {isNearPartitionCap && (
              <p className="mt-1.5 text-[11px] font-medium text-amber-900">
                Approaching max_partitions cap — consider reducing partition columns or raising the
                cap.
              </p>
            )}
          </div>
        )}

        <p className="text-[11px] text-slate-500 leading-snug">
          Preserves observed column frequencies and NULL rates via two-pass profiling.
        </p>
      </div>
    );
  }

  if (action === 'continuous') {
    const dpEnabled = Boolean(params?.differential_privacy);
    const trimmedMaxPartitions = displayedMaxPartitions.trim();
    const parsedMaxPartitions = parseIntegerDraft(displayedMaxPartitions);
    const maxPartitionsError =
      trimmedMaxPartitions !== '' &&
      (parsedMaxPartitions === null || parsedMaxPartitions < 1 || parsedMaxPartitions > 10000)
        ? 'Max partitions must be a whole number between 1 and 10000.'
        : null;
    const maxPartitionsErrorId = `${editorIdPrefix}-continuous-max-partitions-error`;

    const trimmedEpsilon = displayedContinuousEpsilon.trim();
    const parsedEpsilon = parseFiniteNumberDraft(displayedContinuousEpsilon);
    const epsilonError =
      dpEnabled &&
      trimmedEpsilon !== '' &&
      (parsedEpsilon === null || parsedEpsilon < 0.1 || parsedEpsilon > 10.0)
        ? 'Epsilon must be a finite number between 0.1 and 10.'
        : null;
    const epsilonErrorId = `${editorIdPrefix}-continuous-epsilon-error`;

    const trimmedMinPartSize = displayedContinuousMinPartitionSize.trim();
    const parsedMinPartSize = parseIntegerDraft(displayedContinuousMinPartitionSize);
    const minPartSizeError =
      dpEnabled &&
      trimmedMinPartSize !== '' &&
      (parsedMinPartSize === null || parsedMinPartSize < 2 || parsedMinPartSize > 10000)
        ? 'Min partition size must be a whole number between 2 and 10000.'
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
    }
    const boundsErrorId = `${editorIdPrefix}-continuous-bounds-error`;
    const partitionSelectId = `${editorIdPrefix}-continuous-partition-by-add`;
    const dpSwitchId = `${editorIdPrefix}-continuous-dp-switch`;

    const selectedPartitionSet = new Set(selectedPartitionBy);
    const eligiblePartitionColumns = tableColumns.filter(
      (col) =>
        col.name !== currentColumnName &&
        !selectedPartitionSet.has(col.name) &&
        (col.action === undefined || col.action === 'keep' || col.action === 'categorical'),
    );

    const handleAddPartitionColumn = (colName: string) => {
      const trimmed = colName.trim();
      if (!trimmed || selectedPartitionSet.has(trimmed)) return;
      onChange({
        ...params,
        partition_by: [...selectedPartitionBy, trimmed],
      });
    };

    const handleRemovePartitionColumn = (colName: string, index: number) => {
      armPartitionRemovalFocus(index);
      const remaining = selectedPartitionBy.filter((c) => c !== colName);
      const next: TransformParams = { ...params };
      if (remaining.length > 0) {
        next.partition_by = remaining;
      } else {
        delete next.partition_by;
      }
      onChange(Object.keys(next).length > 0 ? next : null);
    };

    const handleToggleDp = () => {
      if (!editable) return;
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
          epsilon: params?.epsilon ?? 1.0,
          min_partition_size: params?.min_partition_size ?? 25,
        });
      }
    };

    const showPartitionControls = tableColumns.length > 0 || selectedPartitionBy.length > 0;
    const partitionRatio =
      continuousSummary && continuousSummary.max_partitions > 0
        ? continuousSummary.observed_partitions / continuousSummary.max_partitions
        : 0;
    const isNearPartitionCap = continuousSummary !== null && partitionRatio >= 0.8;
    const partitionPercent = Math.min(100, Math.round(partitionRatio * 100));
    const numberFormatter = new Intl.NumberFormat(undefined, {
      maximumFractionDigits: 2,
    });

    return (
      <div className={compact ? 'space-y-2' : 'space-y-3'}>
        <p className="text-[11px] text-slate-500 leading-snug">
          Fits a statistical distribution per partition and samples correlated numeric values.
        </p>

        {extraContinuousContent}

        <div className={compact ? 'space-y-2' : 'grid grid-cols-1 gap-3 sm:grid-cols-[1fr_112px]'}>
          {showPartitionControls && (
            <div className="space-y-1.5">
              <label htmlFor={partitionSelectId} className={labelClass}>
                Partition by
              </label>

              {selectedPartitionBy.length > 0 && (
                <div
                  className="flex flex-wrap items-center gap-1.5"
                  role="list"
                  aria-label="Selected partition columns"
                >
                  {selectedPartitionBy.map((colName, index) => (
                    <span
                      key={colName}
                      role="listitem"
                      className="inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-xs font-medium text-indigo-900"
                    >
                      <span className="font-mono text-[11px]">{colName}</span>
                      {editable && (
                        <button
                          ref={getPartitionRemoveBtnRef(index)}
                          type="button"
                          onClick={() => handleRemovePartitionColumn(colName, index)}
                          aria-label={`Remove partition column ${colName}`}
                          className="ml-0.5 inline-flex h-4 w-4 items-center justify-center rounded text-indigo-700 hover:bg-indigo-100 hover:text-indigo-950 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-indigo-500"
                        >
                          ×
                        </button>
                      )}
                    </span>
                  ))}
                </div>
              )}

              <Select
                ref={partitionAddSelectRef}
                id={partitionSelectId}
                disabled={!editable || eligiblePartitionColumns.length === 0}
                value=""
                onChange={(e) => {
                  if (e.target.value) {
                    handleAddPartitionColumn(e.target.value);
                  }
                }}
                className={selectClass}
              >
                <option value="">
                  {eligiblePartitionColumns.length > 0
                    ? '+ Add column…'
                    : 'No additional eligible columns'}
                </option>
                {eligiblePartitionColumns.map((col) => (
                  <option key={col.name} value={col.name}>
                    {col.name}
                    {col.action === undefined ? ' (hidden)' : ` (${col.action})`}
                    {col.dataType ? ` · ${col.dataType}` : ''}
                  </option>
                ))}
              </Select>
            </div>
          )}

          <div>
            <label className={labelClass}>
              Max partitions
              <TextInput
                disabled={!editable}
                invalid={Boolean(maxPartitionsError)}
                aria-describedby={maxPartitionsError ? maxPartitionsErrorId : undefined}
                type="number"
                min={1}
                max={10000}
                placeholder="1024"
                value={displayedMaxPartitions}
                onChange={(e) => {
                  const raw = e.target.value;
                  setNumericDraft('maxPartitionsDraft', { source: fullDraftSourceKey, value: raw });
                  const trimmed = raw.trim();
                  if (!trimmed) {
                    const next: TransformParams = { ...params };
                    delete next.max_partitions;
                    onChange(Object.keys(next).length > 0 ? next : null);
                    return;
                  }
                  const parsed = parseIntegerDraft(trimmed);
                  if (parsed !== null && parsed >= 1 && parsed <= 10000) {
                    onChange({
                      ...params,
                      max_partitions: parsed,
                    });
                  }
                }}
                onBlur={() => {
                  const trimmed = displayedMaxPartitions.trim();
                  if (!trimmed) {
                    setNumericDraft('maxPartitionsDraft', null);
                    return;
                  }
                  const parsed = parseIntegerDraft(trimmed);
                  if (parsed !== null && parsed >= 1 && parsed <= 10000) {
                    setNumericDraft('maxPartitionsDraft', null);
                    if (parsed !== params?.max_partitions) {
                      onChange({
                        ...params,
                        max_partitions: parsed,
                      });
                    }
                  }
                }}
                className={`${inputClass} font-mono`}
              />
            </label>
            {maxPartitionsError && (
              <p
                id={maxPartitionsErrorId}
                role="alert"
                className="mt-1 text-[11px] font-medium text-rose-700"
              >
                {maxPartitionsError}
              </p>
            )}
          </div>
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
                    min={0.1}
                    max={10}
                    placeholder="1.0"
                    value={displayedContinuousEpsilon}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setNumericDraft('continuousEpsilonDraft', {
                        source: fullDraftSourceKey,
                        value: raw,
                      });
                      const trimmed = raw.trim();
                      if (!trimmed) {
                        const next: TransformParams = { ...params };
                        delete next.epsilon;
                        onChange(Object.keys(next).length > 0 ? next : null);
                        return;
                      }
                      const parsed = parseFiniteNumberDraft(trimmed);
                      if (parsed !== null && parsed >= 0.1 && parsed <= 10.0) {
                        onChange({ ...params, epsilon: parsed });
                      }
                    }}
                    onBlur={() => {
                      const trimmed = displayedContinuousEpsilon.trim();
                      if (!trimmed) {
                        setNumericDraft('continuousEpsilonDraft', null);
                        return;
                      }
                      const parsed = parseFiniteNumberDraft(trimmed);
                      if (parsed !== null && parsed >= 0.1 && parsed <= 10.0) {
                        setNumericDraft('continuousEpsilonDraft', null);
                        if (parsed !== params?.epsilon) {
                          onChange({ ...params, epsilon: parsed });
                        }
                      }
                    }}
                    className={`${inputClass} font-mono`}
                  />
                </label>
                {epsilonError && (
                  <p
                    id={epsilonErrorId}
                    role="alert"
                    className="mt-1 text-[11px] font-medium text-rose-700"
                  >
                    {epsilonError}
                  </p>
                )}
              </div>

              <div>
                <label className={labelClass}>
                  Min partition size
                  <TextInput
                    disabled={!editable}
                    invalid={Boolean(minPartSizeError)}
                    aria-describedby={minPartSizeError ? minPartSizeErrorId : undefined}
                    type="number"
                    min={2}
                    max={10000}
                    placeholder="25"
                    value={displayedContinuousMinPartitionSize}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setNumericDraft('continuousMinPartitionSizeDraft', {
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
                      const parsed = parseIntegerDraft(trimmed);
                      if (parsed !== null && parsed >= 2 && parsed <= 10000) {
                        onChange({ ...params, min_partition_size: parsed });
                      }
                    }}
                    onBlur={() => {
                      const trimmed = displayedContinuousMinPartitionSize.trim();
                      if (!trimmed) {
                        setNumericDraft('continuousMinPartitionSizeDraft', null);
                        return;
                      }
                      const parsed = parseIntegerDraft(trimmed);
                      if (parsed !== null && parsed >= 2 && parsed <= 10000) {
                        setNumericDraft('continuousMinPartitionSizeDraft', null);
                        if (parsed !== params?.min_partition_size) {
                          onChange({ ...params, min_partition_size: parsed });
                        }
                      }
                    }}
                    className={`${inputClass} font-mono`}
                  />
                </label>
                {minPartSizeError && (
                  <p
                    id={minPartSizeErrorId}
                    role="alert"
                    className="mt-1 text-[11px] font-medium text-rose-700"
                  >
                    {minPartSizeError}
                  </p>
                )}
              </div>
            </div>
          )}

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
                    setNumericDraft('continuousMinDraft', {
                      source: fullDraftSourceKey,
                      value: raw,
                    });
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
                      setNumericDraft('continuousMinDraft', null);
                      return;
                    }
                    const parsed = parseFiniteNumberDraft(trimmed);
                    if (parsed !== null) {
                      setNumericDraft('continuousMinDraft', null);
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
                    setNumericDraft('continuousMaxDraft', {
                      source: fullDraftSourceKey,
                      value: raw,
                    });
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
                      setNumericDraft('continuousMaxDraft', null);
                      return;
                    }
                    const parsed = parseFiniteNumberDraft(trimmed);
                    if (parsed !== null) {
                      setNumericDraft('continuousMaxDraft', null);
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

          {boundsError && (
            <p id={boundsErrorId} role="alert" className="text-[11px] font-medium text-rose-700">
              {boundsError}
            </p>
          )}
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
            <div
              role="alert"
              className="space-y-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-800"
            >
              <p className="font-medium">At least one category value is required before saving.</p>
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
                    {rowError && (
                      <p
                        id={rowErrorId}
                        role="alert"
                        className="mt-1 text-[11px] font-medium text-rose-700"
                      >
                        {rowError}
                      </p>
                    )}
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
                  setNumericDraft('seqStartDraft', { source: fullDraftSourceKey, value: raw });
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
                    setNumericDraft('seqStartDraft', null);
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
                  setNumericDraft('seqStepDraft', { source: fullDraftSourceKey, value: raw });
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
                    setNumericDraft('seqStepDraft', null);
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
                  setNumericDraft('randMinDraft', { source: fullDraftSourceKey, value: raw });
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
                    setNumericDraft('randMinDraft', null);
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
                  setNumericDraft('randMaxDraft', { source: fullDraftSourceKey, value: raw });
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
                    setNumericDraft('randMaxDraft', null);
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
                  setNumericDraft('randTsStartDraft', { source: fullDraftSourceKey, value: raw });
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
                    setNumericDraft('randTsStartDraft', null);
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
                  setNumericDraft('randTsEndDraft', { source: fullDraftSourceKey, value: raw });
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
                    setNumericDraft('randTsEndDraft', null);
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

    const trimmedMaxPartitions = displayedMaxPartitions.trim();
    const parsedMaxPartitions = parseIntegerDraft(displayedMaxPartitions);
    const maxPartitionsError =
      trimmedMaxPartitions !== '' &&
      (parsedMaxPartitions === null || parsedMaxPartitions < 1 || parsedMaxPartitions > 10000)
        ? 'Max partitions must be a whole number between 1 and 10000.'
        : null;
    const maxPartitionsErrorId = `${editorIdPrefix}-max-partitions-error`;
    const partitionSelectId = `${editorIdPrefix}-partition-by-add`;

    const selectedPartitionSet = new Set(selectedPartitionBy);
    const tableColumnsByName = new Map(tableColumns.map((col) => [col.name, col]));
    const eligiblePartitionColumns = tableColumns.filter(
      (col) =>
        !selectedPartitionSet.has(col.name) &&
        getEventTimestampsPartitionColumnBlockReason({
          columnName: col.name,
          column: col,
          currentColumnName,
          environment,
        }) === null,
    );
    const excludedPartitionColumnCount = tableColumns.filter(
      (col) =>
        col.name !== currentColumnName &&
        !selectedPartitionSet.has(col.name) &&
        getEventTimestampsPartitionColumnBlockReason({
          columnName: col.name,
          column: col,
          currentColumnName,
          environment,
        }) !== null,
    ).length;
    const invalidSelectedPartitions = selectedPartitionBy
      .map((colName) => ({
        columnName: colName,
        reason: getEventTimestampsPartitionColumnBlockReason({
          columnName: colName,
          column: tableColumnsByName.get(colName.trim()),
          currentColumnName,
          environment,
        }),
      }))
      .filter((entry): entry is { columnName: string; reason: string } => entry.reason !== null);
    const invalidPartitionReasonByName = new Map(
      invalidSelectedPartitions.map((entry) => [entry.columnName, entry.reason]),
    );

    const handleAddPartitionColumn = (colName: string) => {
      const trimmed = colName.trim();
      if (!trimmed || selectedPartitionSet.has(trimmed)) return;
      onChange({
        ...params,
        partition_by: [...selectedPartitionBy, trimmed],
      });
    };

    const handleRemovePartitionColumn = (colName: string, index: number) => {
      armPartitionRemovalFocus(index);
      const remaining = selectedPartitionBy.filter((c) => c !== colName);
      const next: TransformParams = { ...params };
      if (remaining.length > 0) {
        next.partition_by = remaining;
      } else {
        delete next.partition_by;
      }
      onChange(Object.keys(next).length > 0 ? next : null);
    };

    const showPartitionControls = tableColumns.length > 0 || selectedPartitionBy.length > 0;
    const partitionRatio =
      partitionSummary && partitionSummary.max_partitions > 0
        ? partitionSummary.observed_partitions / partitionSummary.max_partitions
        : 0;
    const isNearPartitionCap = partitionSummary !== null && partitionRatio >= 0.8;
    const partitionPercent = Math.min(100, Math.round(partitionRatio * 100));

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
                    setNumericDraft('sequenceGroupDraft', {
                      source: fullDraftSourceKey,
                      value: raw,
                    });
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
                      setNumericDraft('sequenceGroupDraft', null);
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
              {sequenceGroupError && (
                <p
                  id={sequenceGroupErrorId}
                  role="alert"
                  className="mt-1 text-[11px] font-medium text-rose-700"
                >
                  {sequenceGroupError}
                </p>
              )}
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
                    setNumericDraft('sequenceOrderDraft', {
                      source: fullDraftSourceKey,
                      value: raw,
                    });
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
                      setNumericDraft('sequenceOrderDraft', null);
                      return;
                    }
                    const parsed = parseIntegerDraft(trimmed);
                    if (parsed !== null && parsed >= 1 && parsed <= 65535) {
                      setNumericDraft('sequenceOrderDraft', null);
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
              {sequenceOrderError && (
                <p
                  id={sequenceOrderErrorId}
                  role="alert"
                  className="mt-1 text-[11px] font-medium text-rose-700"
                >
                  {sequenceOrderError}
                </p>
              )}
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

            <div className="space-y-1.5">
              <label htmlFor={partitionSelectId} className={labelClass}>
                Partition by
              </label>

              {selectedPartitionBy.length > 0 && (
                <div
                  className="flex flex-wrap items-center gap-1.5"
                  role="list"
                  aria-label="Selected partition columns"
                >
                  {selectedPartitionBy.map((colName, index) => {
                    const invalidReason = invalidPartitionReasonByName.get(colName) ?? null;
                    return (
                      <span
                        key={colName}
                        role="listitem"
                        data-invalid={invalidReason ? 'true' : undefined}
                        title={invalidReason ?? undefined}
                        className={
                          invalidReason
                            ? 'inline-flex items-center gap-1 rounded-md border border-rose-300 bg-rose-50 px-2 py-0.5 text-xs font-medium text-rose-800'
                            : 'inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-xs font-medium text-indigo-800'
                        }
                      >
                        <span className="font-mono text-[11px]">{colName}</span>
                        {editable && (
                          <button
                            ref={getPartitionRemoveBtnRef(index)}
                            type="button"
                            onClick={() => handleRemovePartitionColumn(colName, index)}
                            aria-label={`Remove partition column ${colName}`}
                            className={
                              invalidReason
                                ? 'ml-0.5 inline-flex h-4 w-4 items-center justify-center rounded text-rose-600 hover:bg-rose-100 hover:text-rose-900 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-rose-500'
                                : 'ml-0.5 inline-flex h-4 w-4 items-center justify-center rounded text-indigo-600 hover:bg-indigo-100 hover:text-indigo-900 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-indigo-500'
                            }
                          >
                            ×
                          </button>
                        )}
                      </span>
                    );
                  })}
                </div>
              )}

              {invalidSelectedPartitions.length > 0 && (
                <div
                  id={`${partitionSelectId}-error`}
                  role="alert"
                  data-testid="event-timestamps-partition-by-error"
                  className="space-y-1 rounded-md border border-rose-200 bg-rose-50 px-2.5 py-2 text-[11px] font-medium text-rose-800"
                >
                  {invalidSelectedPartitions.map((entry) => (
                    <p key={entry.columnName}>{entry.reason}</p>
                  ))}
                </div>
              )}

              <Select
                ref={partitionAddSelectRef}
                id={partitionSelectId}
                disabled={!editable || eligiblePartitionColumns.length === 0}
                aria-invalid={invalidSelectedPartitions.length > 0 || undefined}
                aria-describedby={
                  invalidSelectedPartitions.length > 0 ? `${partitionSelectId}-error` : undefined
                }
                value=""
                onChange={(e) => {
                  if (e.target.value) {
                    handleAddPartitionColumn(e.target.value);
                  }
                }}
                className={selectClass}
              >
                <option value="">
                  {eligiblePartitionColumns.length > 0
                    ? '+ Add column…'
                    : 'No additional eligible columns'}
                </option>
                {eligiblePartitionColumns.map((col) => (
                  <option key={col.name} value={col.name}>
                    {col.name}
                    {col.action ? ` (${col.action})` : ''}
                    {col.dataType ? ` · ${col.dataType}` : ''}
                  </option>
                ))}
              </Select>

              {excludedPartitionColumnCount > 0 && (
                <p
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
              )}
            </div>

            <div>
              <label className={labelClass}>
                Max partitions
                <TextInput
                  disabled={!editable}
                  invalid={Boolean(maxPartitionsError)}
                  aria-describedby={maxPartitionsError ? maxPartitionsErrorId : undefined}
                  type="number"
                  min={1}
                  max={10000}
                  placeholder="1000"
                  value={displayedMaxPartitions}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setNumericDraft('maxPartitionsDraft', {
                      source: fullDraftSourceKey,
                      value: raw,
                    });
                    const trimmed = raw.trim();
                    if (!trimmed) {
                      const next: TransformParams = { ...params };
                      delete next.max_partitions;
                      onChange(Object.keys(next).length > 0 ? next : null);
                      return;
                    }
                    const parsed = parseIntegerDraft(trimmed);
                    if (parsed !== null && parsed >= 1 && parsed <= 10000) {
                      onChange({
                        ...params,
                        max_partitions: parsed,
                      });
                    }
                  }}
                  onBlur={() => {
                    const trimmed = displayedMaxPartitions.trim();
                    if (!trimmed) {
                      setNumericDraft('maxPartitionsDraft', null);
                      return;
                    }
                    const parsed = parseIntegerDraft(trimmed);
                    if (parsed !== null && parsed >= 1 && parsed <= 10000) {
                      setNumericDraft('maxPartitionsDraft', null);
                      if (parsed !== params?.max_partitions) {
                        onChange({
                          ...params,
                          max_partitions: parsed,
                        });
                      }
                    }
                  }}
                  className={inputClass}
                />
              </label>
              {maxPartitionsError && (
                <p
                  id={maxPartitionsErrorId}
                  role="alert"
                  className="mt-1 text-[11px] font-medium text-rose-700"
                >
                  {maxPartitionsError}
                </p>
              )}
            </div>

            {selectedPartitionBy.length > 0 && partitionSummary && (
              <div
                data-testid="partition-cardinality-preview"
                className={`rounded-md border p-2.5 text-xs ${
                  isNearPartitionCap
                    ? 'border-amber-300 bg-amber-50/80 text-amber-950'
                    : 'border-slate-200 bg-white text-slate-800'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-[11px] tracking-tight">
                    Observed partitions
                  </span>
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${
                      isNearPartitionCap
                        ? 'bg-amber-100 text-amber-900'
                        : 'bg-slate-100 text-slate-700'
                    }`}
                  >
                    {partitionSummary.observed_partitions.toLocaleString()} /{' '}
                    {partitionSummary.max_partitions.toLocaleString()}
                  </span>
                </div>
                <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
                  <div
                    className={`h-full rounded-full transition-all ${
                      isNearPartitionCap ? 'bg-amber-500' : 'bg-indigo-500'
                    }`}
                    style={{ width: `${partitionPercent}%` }}
                  />
                </div>
                {isNearPartitionCap && (
                  <p className="mt-1.5 text-[11px] font-medium text-amber-900">
                    Approaching max_partitions cap — consider reducing partition columns or raising
                    the cap.
                  </p>
                )}
              </div>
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
