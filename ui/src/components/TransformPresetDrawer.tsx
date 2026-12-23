import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
  type SubmitEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  BookmarkPlus,
  ChevronDown,
  ChevronRight,
  Pencil,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  useCreateTransformPreset,
  useDeleteTransformPreset,
  useKeys,
  useUpdateTransformPreset,
} from '../api/hooks';
import type {
  ColumnAction,
  FakeKind,
  GeneralizeMode,
  LogicalTypeParam,
  ParseErrorFallback,
  PathRuleParam,
  PolicyColumnRule,
  PolicyEnvironment,
  PolicyTableRule,
  TransformParams,
  TransformPresetRecord,
} from '../api/types';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useSession } from '../context/SessionContext';
import { POLICY_COLUMN_ACTIONS } from '../lib/policyJson';
import { useListRemovalFocus } from '../lib/useDismissFocusRestore';
import {
  actionSupportsKeyName,
  applyRuleActionChange,
  defaultPathRulesForAction,
  FAKE_KINDS,
  formatFakeKind,
  formatParseErrorFallback,
  LEAF_COLUMN_ACTIONS,
  PARSE_ERROR_FALLBACKS,
  sanitizeTransformParamsForAction,
  SIMPLE_CAST_TYPES,
  validateLinkGroupName,
} from '../lib/transformParams';
import {
  ActionButton,
  Checkbox,
  ClearableTextInput,
  FormField,
  OutlinedButton,
  Select,
  TextInput,
} from './FormControls';
import { InlineConfirmAction } from './InlineConfirmAction';
import { LoadingStatus } from './LiveStatusRegion';
import { ModalDialog } from './ModalDialog';
import { ScrollableRegion } from './ScrollableRegion';
import { ClassificationBadge } from './StatusBadge';
import { TransformPresetOptions } from './TransformPresetOptions';
import { useColumnPreview } from './useColumnPreview';

export interface TransformPresetDrawerProps {
  policyId: string;
  snapshotId: string | null;
  environment: PolicyEnvironment;
  tableRule: PolicyTableRule;
  columnRule: PolicyColumnRule;
  presets: readonly TransformPresetRecord[];
  editable: boolean;
  canAuthor: boolean;
  canPreview: boolean;
  onUpdateColumn: (patch: Partial<PolicyColumnRule>) => void;
  onClose: () => void;
  /** Optional fallback element to focus on close when the original trigger is unavailable. */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

type GeneralizeModeKey = '' | 'zip3_safe_harbor' | 'year_only' | 'bucket';

type CastTypeKey = '' | (typeof SIMPLE_CAST_TYPES)[number] | 'decimal' | 'fixed_size_binary';

interface NumericDraft {
  source: string;
  value: string;
}

const INVALID_LINK_GROUP_PRESET_ERROR = 'Fix the invalid link group before saving this preset.';

function parseIntegerDraft(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isNaN(parsed) ? null : parsed;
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

function cloneParams(params: TransformParams | null | undefined): TransformParams | null {
  if (!params) return null;
  return JSON.parse(JSON.stringify(params)) as TransformParams;
}

function formatPreviewPayload(raw: string, action: ColumnAction): string {
  if (action === 'json_mask') {
    try {
      return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      return raw;
    }
  }
  return raw;
}

interface BucketDraftHandlers {
  displayedValue: string;
  onChange: (raw: string) => void;
  onBlur: () => void;
}

interface LeafActionParamsEditorProps {
  action: ColumnAction;
  params: TransformParams | null;
  editable: boolean;
  maxKeepLast: number;
  isLowerEnvPhiDirect: boolean;
  variant: 'column' | 'path';
  onChangeParams: (nextParams: TransformParams | null) => void;
  bucketDraft?: BucketDraftHandlers;
  fakeExtra?: ReactNode;
}

function LeafActionParamsEditor({
  action,
  params,
  editable,
  maxKeepLast,
  isLowerEnvPhiDirect,
  variant,
  onChangeParams,
  bucketDraft,
  fakeExtra,
}: LeafActionParamsEditorProps) {
  const isColumn = variant === 'column';

  if (action === 'redact') {
    const handleMaskCharChange = (raw: string) =>
      onChangeParams({
        ...params,
        mask_char: raw || undefined,
      });

    const handleKeepLastChange = (raw: string) => {
      const parsed = Number.parseInt(raw, 10);
      onChangeParams({
        ...params,
        keep_last: Number.isNaN(parsed) ? (isColumn ? undefined : 0) : parsed,
      });
    };

    if (isColumn) {
      return (
        <div className="space-y-3">
          <FormField
            label="Mask character"
            hint="Single non-whitespace character"
            className="space-y-1"
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                disabled={!editable}
                maxLength={1}
                value={params?.mask_char ?? ''}
                onChange={(e) => handleMaskCharChange(e.target.value)}
                placeholder="*"
                className="mt-1 w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
              />
            )}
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
            {(controlProps) => (
              <TextInput
                {...controlProps}
                disabled={!editable}
                type="number"
                min={0}
                max={maxKeepLast}
                placeholder="4"
                value={params?.keep_last ?? ''}
                onChange={(e) => handleKeepLastChange(e.target.value)}
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
              />
            )}
          </FormField>
        </div>
      );
    }

    return (
      <div className="grid grid-cols-2 gap-2">
        <label className="block text-[11px] font-medium text-slate-700">
          Mask char
          <TextInput
            disabled={!editable}
            maxLength={1}
            value={params?.mask_char ?? '*'}
            onChange={(e) => handleMaskCharChange(e.target.value)}
            className="mt-1 w-full rounded-md bg-white px-2 py-1 font-mono text-xs"
          />
        </label>
        <label className="block text-[11px] font-medium text-slate-700">
          Keep last (0–{maxKeepLast})
          <TextInput
            disabled={!editable}
            type="number"
            min={0}
            max={maxKeepLast}
            value={params?.keep_last ?? 4}
            onChange={(e) => handleKeepLastChange(e.target.value)}
            className="mt-1 w-full rounded-md bg-white px-2 py-1 text-xs"
          />
        </label>
      </div>
    );
  }

  if (action === 'tokenize') {
    const handleFpeChange = (checked: boolean) =>
      onChangeParams({
        format_preserving: checked,
      });

    if (isColumn) {
      return (
        <label className="flex items-start gap-2 pt-1 cursor-pointer">
          <Checkbox
            disabled={!editable}
            checked={Boolean(params?.format_preserving)}
            onChange={(e) => handleFpeChange(e.target.checked)}
            className="mt-0.5"
          />
          <span className="text-xs text-slate-700 leading-snug">
            Format-preserving (Feistel FPE)
          </span>
        </label>
      );
    }

    return (
      <label className="flex items-center gap-2 text-xs text-slate-700">
        <Checkbox
          disabled={!editable}
          checked={Boolean(params?.format_preserving)}
          onChange={(e) => handleFpeChange(e.target.checked)}
        />
        Format-preserving (FPE)
      </label>
    );
  }

  if (action === 'fake') {
    const handleKindChange = (raw: string) => {
      const nextKind = raw ? (raw as FakeKind) : undefined;
      if (isColumn) {
        onChangeParams({
          ...params,
          kind: nextKind,
        });
      } else {
        onChangeParams(nextKind ? { kind: nextKind } : null);
      }
    };

    const kindOptions = (
      <>
        <option value="">{isColumn ? 'Auto (infer from column)' : 'Auto (infer from path)'}</option>
        {FAKE_KINDS.map((k) => (
          <option key={k} value={k}>
            {formatFakeKind(k)}
          </option>
        ))}
      </>
    );

    if (isColumn) {
      return (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-slate-700">
              Synthetic kind
              <Select
                disabled={!editable}
                value={params?.kind ?? ''}
                onChange={(e) => handleKindChange(e.target.value)}
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
              >
                {kindOptions}
              </Select>
            </label>
          </div>
          {fakeExtra}
        </div>
      );
    }

    return (
      <label className="block text-[11px] font-medium text-slate-700">
        Fake category
        <Select
          disabled={!editable}
          value={params?.kind ?? ''}
          onChange={(e) => handleKindChange(e.target.value)}
          className="mt-1 w-full rounded-md bg-white px-2 py-1.5 text-xs"
        >
          {kindOptions}
        </Select>
      </label>
    );
  }

  if (action === 'date_shift') {
    const handleMaxDaysChange = (raw: string) => {
      const parsed = Number.parseInt(raw, 10);
      onChangeParams({
        ...params,
        max_days: Number.isNaN(parsed) ? (isColumn ? undefined : 180) : parsed,
      });
    };

    const handleGeneralizeOver89Change = (checked: boolean) =>
      onChangeParams({
        ...params,
        generalize_over_89: checked,
      });

    if (isColumn) {
      return (
        <div className="space-y-3">
          <FormField label="Max shift days" hint="Must be at least 1 day" className="space-y-1">
            {(controlProps) => (
              <TextInput
                {...controlProps}
                disabled={!editable}
                type="number"
                min={1}
                placeholder="180"
                value={params?.max_days ?? ''}
                onChange={(e) => handleMaxDaysChange(e.target.value)}
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
              />
            )}
          </FormField>
          <label className="flex items-start gap-2 pt-0.5 cursor-pointer">
            <Checkbox
              disabled={!editable}
              checked={Boolean(params?.generalize_over_89)}
              onChange={(e) => handleGeneralizeOver89Change(e.target.checked)}
              className="mt-0.5"
            />
            <span className="text-xs text-slate-700 leading-snug">
              Generalize age &gt; 89 (HIPAA Safe Harbor)
            </span>
          </label>
        </div>
      );
    }

    return (
      <div className="space-y-2">
        <label className="block text-[11px] font-medium text-slate-700">
          Max shift days
          <TextInput
            disabled={!editable}
            type="number"
            min={1}
            max={3650}
            value={params?.max_days ?? 180}
            onChange={(e) => handleMaxDaysChange(e.target.value)}
            className="mt-1 w-full rounded-md bg-white px-2 py-1 text-xs"
          />
        </label>
        <label className="flex items-center gap-2 text-xs text-slate-700">
          <Checkbox
            disabled={!editable}
            checked={Boolean(params?.generalize_over_89)}
            onChange={(e) => handleGeneralizeOver89Change(e.target.checked)}
          />
          HIPAA Safe Harbor age &gt; 89 top-coding
        </label>
      </div>
    );
  }

  if (action === 'generalize') {
    const modeKey = generalizeModeKey(params?.mode);
    const bucketWidth =
      params?.mode && typeof params.mode === 'object' && 'bucket' in params.mode
        ? params.mode.bucket
        : 10;

    const handleModeChange = (val: GeneralizeModeKey) => {
      if (!val) {
        onChangeParams(null);
      } else if (val === 'bucket') {
        onChangeParams({ mode: { bucket: bucketWidth } });
      } else {
        onChangeParams({ mode: val });
      }
    };

    const modeOptions = (
      <>
        <option value="">{isColumn ? 'Auto (infer from column)' : 'Auto'}</option>
        <option value="zip3_safe_harbor">ZIP3 Safe Harbor</option>
        <option value="year_only">Year only</option>
        <option value="bucket">Numeric bucket</option>
      </>
    );

    if (isColumn) {
      return (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-slate-700">
              Generalization mode
              <Select
                disabled={!editable}
                value={modeKey}
                onChange={(e) => handleModeChange(e.target.value as GeneralizeModeKey)}
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
              >
                {modeOptions}
              </Select>
            </label>
          </div>
          {modeKey === 'bucket' && (
            <FormField label="Bucket width" hint="Must be at least 2" className="space-y-1">
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  disabled={!editable}
                  type="number"
                  min={2}
                  value={bucketDraft ? bucketDraft.displayedValue : String(bucketWidth)}
                  onChange={(e) => {
                    if (bucketDraft) {
                      bucketDraft.onChange(e.target.value);
                      return;
                    }
                    const parsed = Number.parseInt(e.target.value, 10);
                    onChangeParams({ mode: { bucket: Number.isNaN(parsed) ? 2 : parsed } });
                  }}
                  onBlur={bucketDraft?.onBlur}
                  className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
                />
              )}
            </FormField>
          )}
        </div>
      );
    }

    return (
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="block text-[11px] font-medium text-slate-700">
          Mode
          <Select
            disabled={!editable}
            value={modeKey}
            onChange={(e) => handleModeChange(e.target.value as GeneralizeModeKey)}
            className="mt-1 w-full rounded-md bg-white px-2 py-1.5 text-xs"
          >
            {modeOptions}
          </Select>
        </label>
        {modeKey === 'bucket' && (
          <label className="block text-[11px] font-medium text-slate-700">
            Bucket width
            <TextInput
              disabled={!editable}
              type="number"
              min={2}
              value={bucketWidth}
              onChange={(e) => {
                const parsed = Number.parseInt(e.target.value, 10);
                onChangeParams({
                  mode: { bucket: Number.isNaN(parsed) ? 2 : parsed },
                });
              }}
              className="mt-1 w-full rounded-md bg-white px-2 py-1 text-xs"
            />
          </label>
        )}
      </div>
    );
  }

  return null;
}

export function TransformPresetDrawer({
  policyId,
  snapshotId,
  environment,
  tableRule,
  columnRule,
  presets,
  editable,
  canAuthor,
  canPreview,
  onUpdateColumn,
  onClose,
  returnFocusRef,
}: TransformPresetDrawerProps) {
  const titleId = useId();
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const presetSelectRef = useRef<HTMLSelectElement | null>(null);
  const savePresetButtonRef = useRef<HTMLButtonElement | null>(null);
  const editPresetButtonRef = useRef<HTMLButtonElement | null>(null);
  const addPathRuleButtonRef = useRef<HTMLButtonElement | null>(null);
  const presetSelectId = useId();
  const actionSelectId = useId();
  const keyInputId = useId();
  const linkGroupDatalistId = useId();

  const { hasPermission } = useSession();
  const announce = useLiveAnnounce();
  const lastAnnouncedPreviewRef = useRef('');
  const canReadKeys = hasPermission('keys:read');
  const keysQuery = useKeys(canReadKeys);
  const tokenizationKeys = useMemo(
    () => (keysQuery.data ?? []).filter((k) => k.purpose === 'tokenization'),
    [keysQuery.data],
  );

  const createPreset = useCreateTransformPreset();
  const updatePreset = useUpdateTransformPreset();
  const deletePreset = useDeleteTransformPreset();

  const [presetFormMode, setPresetFormMode] = useState<'create' | 'edit' | null>(null);
  const [presetName, setPresetName] = useState('');
  const [presetDescription, setPresetDescription] = useState('');
  const [presetError, setPresetError] = useState<string | null>(null);
  const [isConfirmingDelete, setIsConfirmingDelete] = useState(false);
  const [payloadPreviewOpen, setPayloadPreviewOpen] = useState(true);
  const [invalidLinkGroupDraft, setInvalidLinkGroupDraft] = useState<{
    source: string;
    value: string;
  } | null>(null);

  const [bucketWidthDraft, setBucketWidthDraft] = useState<NumericDraft | null>(null);
  const [precisionDraft, setPrecisionDraft] = useState<NumericDraft | null>(null);
  const [scaleDraft, setScaleDraft] = useState<NumericDraft | null>(null);
  const [fixedLenDraft, setFixedLenDraft] = useState<NumericDraft | null>(null);

  const activePreset = useMemo(
    () =>
      columnRule.preset_id ? (presets.find((p) => p.id === columnRule.preset_id) ?? null) : null,
    [columnRule.preset_id, presets],
  );
  const effectiveConfirmingDelete =
    isConfirmingDelete && Boolean(activePreset && !activePreset.built_in && canAuthor && editable);

  useEffect(() => {
    if (!presetFormMode) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      const target =
        presetFormMode === 'edit'
          ? (editPresetButtonRef.current ?? closeButtonRef.current)
          : (savePresetButtonRef.current ?? closeButtonRef.current);
      setPresetFormMode(null);
      setPresetError(null);
      target?.focus();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [presetFormMode]);

  useEffect(() => {
    if (!effectiveConfirmingDelete) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setIsConfirmingDelete(false);
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [effectiveConfirmingDelete]);

  const params = columnRule.transform_params ?? null;
  const gModeKey = generalizeModeKey(params?.mode);
  const cTypeKey = castTypeKey(params?.target_type);
  const draftSourceKey = `${tableRule.schema_name}.${tableRule.table_name}.${columnRule.column}:${columnRule.action}:${columnRule.preset_id ?? ''}:${gModeKey}:${cTypeKey}`;

  const activeLinkGroup = columnRule.action === 'fake' ? params?.link_group?.trim() || null : null;
  const activeInvalidLinkGroup =
    columnRule.action === 'fake' &&
    invalidLinkGroupDraft &&
    invalidLinkGroupDraft.source === draftSourceKey
      ? invalidLinkGroupDraft.value
      : null;
  const linkGroupInputValue = activeInvalidLinkGroup ?? params?.link_group ?? '';
  const linkGroupError =
    activeInvalidLinkGroup !== null ? validateLinkGroupName(activeInvalidLinkGroup) : null;
  const hasActiveLinkGroupError = columnRule.action === 'fake' && linkGroupError !== null;
  const formPresetError = hasActiveLinkGroupError ? INVALID_LINK_GROUP_PRESET_ERROR : presetError;

  const existingLinkGroups = useMemo(() => {
    const groups = new Set<string>();
    for (const col of tableRule.columns) {
      if (col.action === 'fake') {
        const group = col.transform_params?.link_group?.trim();
        if (group) groups.add(group);
      }
    }
    return Array.from(groups).sort();
  }, [tableRule.columns]);

  const siblingLinkedColumns = useMemo(() => {
    if (!activeLinkGroup) return [];
    return tableRule.columns
      .filter(
        (col) =>
          col.column !== columnRule.column &&
          col.action === 'fake' &&
          col.transform_params?.link_group?.trim() === activeLinkGroup,
      )
      .map((col) => col.column);
  }, [activeLinkGroup, columnRule.column, tableRule.columns]);

  const linkedPreviewColumns = useMemo(() => {
    if (!activeLinkGroup) return undefined;
    const groupCols = tableRule.columns.filter(
      (col) =>
        col.column === columnRule.column ||
        (col.action === 'fake' && col.transform_params?.link_group?.trim() === activeLinkGroup),
    );
    const hasActive = groupCols.some((col) => col.column === columnRule.column);
    const merged = hasActive
      ? groupCols.map((col) => (col.column === columnRule.column ? columnRule : col))
      : [...groupCols, columnRule];
    return merged.length > 1 ? merged : undefined;
  }, [activeLinkGroup, columnRule, tableRule.columns]);

  const {
    preview: previewResponse,
    columnResult: previewColumnResult,
    error: previewError,
    isLoading: isPreviewLoading,
  } = useColumnPreview({
    policyId,
    snapshotId,
    tableRule,
    columnRule,
    linkedColumns: linkedPreviewColumns,
    enabled: canPreview,
  });
  const previewStatusMessage = useMemo(() => {
    if (previewError) return '';
    if (isPreviewLoading) return 'Updating live preview…';
    if (!previewColumnResult) return '';
    const sampleCount = previewColumnResult.samples.length;
    const sampleSummary = `Live preview updated: ${sampleCount} ${sampleCount === 1 ? 'sample' : 'samples'} shown.`;
    const warningCount = previewColumnResult.warnings.length;
    if (warningCount === 0) return sampleSummary;
    const warningLabel = warningCount === 1 ? 'warning' : 'warnings';
    return `${sampleSummary} ${warningCount} policy validation ${warningLabel}: ${previewColumnResult.warnings.join(' ')}`;
  }, [isPreviewLoading, previewColumnResult, previewError]);

  useEffect(() => {
    if (!canPreview) return;
    if (previewError) {
      lastAnnouncedPreviewRef.current = '';
      return;
    }
    if (!previewStatusMessage) return;
    if (lastAnnouncedPreviewRef.current === previewStatusMessage) return;
    lastAnnouncedPreviewRef.current = previewStatusMessage;
    announce(previewStatusMessage);
  }, [announce, canPreview, previewError, previewStatusMessage]);
  const isLowerEnvPhiDirect =
    environment === 'lower-env' &&
    (columnRule.classification === 'phi.direct' ||
      columnRule.classification === 'free_text_possible_phi');
  const maxKeepLast = isLowerEnvPhiDirect ? 4 : 8;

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

  const displayedBucketWidth =
    bucketWidthDraft && bucketWidthDraft.source === draftSourceKey
      ? bucketWidthDraft.value
      : String(currentBucketWidth);
  const displayedPrecision =
    precisionDraft && precisionDraft.source === draftSourceKey
      ? precisionDraft.value
      : String(currentDecimal.precision);
  const displayedScale =
    scaleDraft && scaleDraft.source === draftSourceKey
      ? scaleDraft.value
      : String(currentDecimal.scale);
  const displayedFixedLen =
    fixedLenDraft && fixedLenDraft.source === draftSourceKey
      ? fixedLenDraft.value
      : String(currentFixedLen);

  const clearNumericDrafts = () => {
    setBucketWidthDraft(null);
    setPrecisionDraft(null);
    setScaleDraft(null);
    setFixedLenDraft(null);
  };

  const clearInvalidLinkGroupDraft = () => {
    setInvalidLinkGroupDraft(null);
    setPresetError((prev) => (prev === INVALID_LINK_GROUP_PRESET_ERROR ? null : prev));
  };

  const resolvePendingNumericParams = (): TransformParams | null => {
    let nextParams: TransformParams | null = params;

    if (
      columnRule.action === 'generalize' &&
      gModeKey === 'bucket' &&
      bucketWidthDraft &&
      bucketWidthDraft.source === draftSourceKey
    ) {
      const parsed = parseIntegerDraft(bucketWidthDraft.value);
      if (parsed !== null) {
        const clamped = Math.max(2, parsed);
        if (clamped !== currentBucketWidth) {
          nextParams = { ...nextParams, mode: { bucket: clamped } };
        }
      }
    }

    if (columnRule.action === 'cast' && cTypeKey === 'decimal') {
      let nextPrecision = currentDecimal.precision;
      let nextScale = currentDecimal.scale;
      let changed = false;

      if (precisionDraft && precisionDraft.source === draftSourceKey) {
        const parsed = parseIntegerDraft(precisionDraft.value);
        if (parsed !== null) {
          const clamped = Math.min(38, Math.max(1, parsed));
          if (clamped !== nextPrecision) {
            nextPrecision = clamped;
            changed = true;
          }
        }
      }

      if (scaleDraft && scaleDraft.source === draftSourceKey) {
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
      columnRule.action === 'cast' &&
      cTypeKey === 'fixed_size_binary' &&
      fixedLenDraft &&
      fixedLenDraft.source === draftSourceKey
    ) {
      const parsed = parseIntegerDraft(fixedLenDraft.value);
      if (parsed !== null) {
        const clamped = Math.max(1, parsed);
        if (clamped !== currentFixedLen) {
          nextParams = { ...nextParams, target_type: { fixed_size_binary: clamped } };
        }
      }
    }

    return nextParams;
  };

  const updateParams = (nextParams: TransformParams | null) => {
    setIsConfirmingDelete(false);
    const cleaned = sanitizeTransformParamsForAction(columnRule.action, nextParams);
    onUpdateColumn({ transform_params: cleaned, preset_id: null });
  };

  const handlePresetChange = (presetId: string) => {
    setPresetError(null);
    setPresetFormMode(null);
    setIsConfirmingDelete(false);
    clearNumericDrafts();
    clearInvalidLinkGroupDraft();
    if (!presetId) {
      onUpdateColumn({ preset_id: null });
      return;
    }
    const chosen = presets.find((p) => p.id === presetId);
    if (!chosen) return;
    const nextAction = chosen.action;
    const nextKeyName = chosen.key_name
      ? chosen.key_name
      : actionSupportsKeyName(nextAction)
        ? (columnRule.key_name ?? null)
        : null;
    onUpdateColumn({
      action: nextAction,
      key_name: nextKeyName,
      transform_params: cloneParams(chosen.transform_params),
      preset_id: chosen.id,
    });
  };

  const handleActionChange = (nextAction: ColumnAction) => {
    setIsConfirmingDelete(false);
    clearNumericDrafts();
    clearInvalidLinkGroupDraft();
    onUpdateColumn(applyRuleActionChange(columnRule, nextAction));
  };

  const openSavePresetForm = () => {
    setIsConfirmingDelete(false);
    setPresetName('');
    setPresetDescription('');
    setPresetError(null);
    setPresetFormMode('create');
  };

  const openEditPresetForm = () => {
    if (!activePreset || activePreset.built_in) return;
    setIsConfirmingDelete(false);
    setPresetName(activePreset.name);
    setPresetDescription(activePreset.description);
    setPresetError(null);
    setPresetFormMode('edit');
  };

  const handlePresetFormSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (hasActiveLinkGroupError) {
      setPresetError(INVALID_LINK_GROUP_PRESET_ERROR);
      return;
    }
    const resolvedParams = resolvePendingNumericParams();
    clearNumericDrafts();
    const cleanedParams = sanitizeTransformParamsForAction(columnRule.action, resolvedParams);
    if (resolvedParams !== params) {
      onUpdateColumn({ transform_params: cleanedParams });
    }
    const trimmedName = presetName.trim();
    if (!trimmedName) {
      setPresetError('Enter a preset name.');
      return;
    }
    setPresetError(null);
    const keyName = actionSupportsKeyName(columnRule.action)
      ? columnRule.key_name?.trim() || null
      : null;

    try {
      if (presetFormMode === 'edit' && activePreset && !activePreset.built_in) {
        const updated = await updatePreset.mutateAsync({
          id: activePreset.id,
          body: {
            name: trimmedName,
            description: presetDescription.trim(),
            action: columnRule.action,
            key_name: keyName,
            transform_params: cleanedParams,
          },
        });
        onUpdateColumn({ preset_id: updated.id });
      } else {
        const created = await createPreset.mutateAsync({
          name: trimmedName,
          description: presetDescription.trim(),
          action: columnRule.action,
          key_name: keyName,
          transform_params: cleanedParams,
        });
        onUpdateColumn({ preset_id: created.id });
      }
      const savedMode = presetFormMode;
      setPresetFormMode(null);
      const target =
        (savedMode === 'edit' ? editPresetButtonRef.current : null) ??
        presetSelectRef.current ??
        savePresetButtonRef.current ??
        closeButtonRef.current;
      target?.focus();
    } catch (err: unknown) {
      setPresetError(errorMessage(err));
    }
  };

  const handleDeleteActivePreset = async () => {
    if (!activePreset || activePreset.built_in) return;
    setPresetError(null);
    try {
      await deletePreset.mutateAsync(activePreset.id);
      onUpdateColumn({ preset_id: null });
      setPresetFormMode(null);
      setIsConfirmingDelete(false);
    } catch (err: unknown) {
      setPresetError(errorMessage(err));
      throw err;
    }
  };

  const isSemiStructured = columnRule.action === 'json_mask' || columnRule.action === 'xml_mask';
  const isLowerEnvSensitive =
    environment === 'lower-env' &&
    (columnRule.classification === 'phi.direct' ||
      columnRule.classification === 'free_text_possible_phi' ||
      columnRule.classification === 'secret');
  const isLowerEnvSecret = environment === 'lower-env' && columnRule.classification === 'secret';

  const currentPathRules: PathRuleParam[] =
    isSemiStructured && params?.path_rules && params.path_rules.length > 0
      ? params.path_rules
      : isSemiStructured
        ? defaultPathRulesForAction(columnRule.action as 'json_mask' | 'xml_mask')
        : [];
  const currentParseErrorFallback: ParseErrorFallback = params?.on_parse_error ?? 'null';

  const { armRemovalFocus: armPathRuleRemovalFocus, getItemRef: getPathRuleDeleteBtnRef } =
    useListRemovalFocus({
      itemCount: currentPathRules.length,
      fallbackRef: addPathRuleButtonRef,
      fallbackRefs: [closeButtonRef],
      fallbackToMainContent: false,
    });

  const updateSemiStructuredParams = (
    nextRules: PathRuleParam[],
    nextFallback: ParseErrorFallback = currentParseErrorFallback,
  ) => {
    updateParams({
      path_rules: nextRules,
      on_parse_error: nextFallback,
    });
  };

  const handleAddPathRule = () => {
    if (!isSemiStructured) return;
    const defaultPath =
      columnRule.action === 'json_mask' ? '$.patient.name' : '/record/patient/name';
    updateSemiStructuredParams([
      ...currentPathRules,
      {
        path: defaultPath,
        action: 'redact',
        transform_params: { mask_char: '*', keep_last: 4 },
      },
    ]);
  };

  const handleUpdatePathRule = (index: number, patch: Partial<PathRuleParam>) => {
    const next = currentPathRules.map((rule, i) => {
      if (i !== index) return rule;
      const merged: PathRuleParam = { ...rule, ...patch };
      if (patch.action && patch.action !== rule.action) {
        const sanitizedSub = sanitizeTransformParamsForAction(
          patch.action,
          merged.transform_params,
        );
        merged.transform_params = sanitizedSub ?? undefined;
        if (!actionSupportsKeyName(patch.action)) {
          delete merged.key_name;
        }
      }
      return merged;
    });
    updateSemiStructuredParams(next);
  };

  const handleMovePathRule = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= currentPathRules.length) return;
    const next = [...currentPathRules];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(target, 0, moved);
    updateSemiStructuredParams(next);
  };

  const handleDeletePathRule = (index: number) => {
    if (currentPathRules.length <= 1) return;
    armPathRuleRemovalFocus(index);
    const next = currentPathRules.filter((_, i) => i !== index);
    updateSemiStructuredParams(next);
  };

  return (
    <ModalDialog
      open
      onClose={onClose}
      labelledBy={titleId}
      initialFocusRef={closeButtonRef}
      returnFocusRef={returnFocusRef}
      preventClose={Boolean(presetFormMode) || effectiveConfirmingDelete}
      dialogTestId="transform-preset-drawer"
      backdropClassName="fixed inset-0 z-50 flex justify-end bg-slate-900/25"
      className={`flex h-full w-full ${isSemiStructured ? 'max-w-[460px]' : 'max-w-[360px]'} flex-col border-l border-slate-200 bg-white shadow-2xl`}
      header={
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="min-w-0">
            <p
              id={titleId}
              className="text-[11px] font-semibold uppercase tracking-wider text-slate-500"
            >
              Transform &amp; Preset
            </p>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <h2
                data-testid="transform-preset-column-name"
                className="truncate font-mono text-sm font-semibold text-slate-900"
                title={`${tableRule.schema_name}.${tableRule.table_name}.${columnRule.column}`}
              >
                {columnRule.column}
              </h2>
              <ClassificationBadge label={columnRule.classification ?? null} />
            </div>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            aria-label="Close transform and preset panel"
            onClick={onClose}
            className="rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      }
      bodyClassName="space-y-4 px-5 py-4"
      footer={
        canPreview ? (
          <div
            data-testid="transform-preset-live-preview"
            className="border-t border-slate-200 bg-slate-50 px-5 py-4"
          >
            <div className="rounded-lg border border-slate-200 bg-white p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                {isSemiStructured ? (
                  <button
                    type="button"
                    aria-expanded={payloadPreviewOpen}
                    onClick={() => setPayloadPreviewOpen((prev) => !prev)}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-slate-600 hover:text-slate-900"
                  >
                    {payloadPreviewOpen ? (
                      <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    Live payload preview
                  </button>
                ) : (
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-600">
                    Live preview
                  </span>
                )}
                <div className="flex items-center gap-1.5">
                  <span data-testid="transform-preset-preview-status" className="sr-only">
                    {previewStatusMessage}
                  </span>
                  <span
                    className={`h-2 w-2 rounded-full ${
                      isPreviewLoading
                        ? 'bg-amber-400 animate-pulse'
                        : previewError
                          ? 'bg-rose-500'
                          : 'bg-emerald-500'
                    }`}
                    aria-hidden="true"
                  />
                </div>
              </div>

              {previewError ? (
                <p role="alert" className="text-xs text-rose-700">
                  {errorMessage(previewError)}
                </p>
              ) : previewColumnResult ? (
                isSemiStructured ? (
                  payloadPreviewOpen && (
                    <div className="space-y-2.5" data-testid="semi-structured-payload-preview">
                      {previewColumnResult.samples.slice(0, 1).map((pair, idx) => (
                        <div
                          key={`payload-${idx}`}
                          className="grid grid-cols-1 gap-2 sm:grid-cols-2"
                        >
                          <div className="space-y-1">
                            <span className="block text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                              Before
                            </span>
                            <ScrollableRegion
                              axis="y"
                              ariaLabel="Before masking payload preview"
                              className="max-h-36 rounded-md border border-slate-200 bg-slate-50 p-2"
                            >
                              <pre className="whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-slate-700">
                                {formatPreviewPayload(pair.input, columnRule.action)}
                              </pre>
                            </ScrollableRegion>
                          </div>
                          <div className="space-y-1">
                            <span className="block text-[10px] font-semibold uppercase tracking-wider text-indigo-700">
                              After
                            </span>
                            <ScrollableRegion
                              axis="y"
                              ariaLabel="After masking payload preview"
                              className="max-h-36 rounded-md border border-indigo-200 bg-indigo-50/50 p-2"
                            >
                              <pre className="whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-indigo-900">
                                {pair.output === null
                                  ? 'NULL'
                                  : formatPreviewPayload(pair.output, columnRule.action)}
                              </pre>
                            </ScrollableRegion>
                          </div>
                        </div>
                      ))}
                      {previewColumnResult.warnings.length > 0 && (
                        <section
                          aria-label="Policy validation warnings"
                          data-testid="transform-preset-preview-warnings"
                          className="mt-2 space-y-1.5 rounded-md border border-amber-300 bg-amber-50 p-2.5 text-[11px] text-amber-900"
                        >
                          <div className="flex items-center gap-1.5 font-semibold text-amber-900">
                            <AlertTriangle
                              className="h-3.5 w-3.5 shrink-0 text-amber-700"
                              aria-hidden="true"
                            />
                            <span>Policy validation warnings</span>
                          </div>
                          <ul className="list-disc space-y-1 pl-4 leading-relaxed">
                            {previewColumnResult.warnings.map((warning, idx) => (
                              <li key={`${idx}-${warning}`}>{warning}</li>
                            ))}
                          </ul>
                        </section>
                      )}
                    </div>
                  )
                ) : (
                  <div className="space-y-1.5">
                    {previewColumnResult.samples.slice(0, 3).map((pair, idx) => (
                      <div
                        key={`${pair.input}-${idx}`}
                        className="flex items-center justify-between gap-2 font-mono text-xs text-slate-700"
                      >
                        <span className="truncate" title={pair.input}>
                          {pair.input}
                        </span>
                        <span className="shrink-0 text-slate-400" aria-hidden="true">
                          →
                        </span>
                        <span
                          className="truncate font-semibold text-indigo-800"
                          title={pair.output ?? 'NULL'}
                        >
                          {previewColumnResult.dropped
                            ? 'dropped'
                            : pair.output === null
                              ? 'NULL'
                              : pair.output}
                        </span>
                      </div>
                    ))}
                    {previewColumnResult.warnings.length > 0 && (
                      <section
                        aria-label="Policy validation warnings"
                        data-testid="transform-preset-preview-warnings"
                        className="mt-2 space-y-1.5 rounded-md border border-amber-300 bg-amber-50 p-2.5 text-[11px] text-amber-900"
                      >
                        <div className="flex items-center gap-1.5 font-semibold text-amber-900">
                          <AlertTriangle
                            className="h-3.5 w-3.5 shrink-0 text-amber-700"
                            aria-hidden="true"
                          />
                          <span>Policy validation warnings</span>
                        </div>
                        <ul className="list-disc space-y-1 pl-4 leading-relaxed">
                          {previewColumnResult.warnings.map((warning, idx) => (
                            <li key={`${idx}-${warning}`}>{warning}</li>
                          ))}
                        </ul>
                      </section>
                    )}
                    {activeLinkGroup && previewResponse && previewResponse.columns.length > 1 && (
                      <div
                        data-testid="transform-preset-linked-preview"
                        className="mt-3 border-t border-slate-200 pt-2.5"
                      >
                        <div className="mb-1.5 text-[11px] font-semibold text-slate-700">
                          Linked preview ({activeLinkGroup})
                        </div>
                        <ScrollableRegion
                          axis="x"
                          ariaLabel={`Linked preview (${activeLinkGroup})`}
                          className="rounded-md border border-slate-200 bg-slate-50/70"
                        >
                          <table
                            aria-label={`Linked preview (${activeLinkGroup})`}
                            className="w-full border-collapse text-left font-mono text-[11px]"
                          >
                            <thead>
                              <tr className="border-b border-slate-200 bg-slate-100/70">
                                {previewResponse.columns.map((colResult) => {
                                  const isCurrent = colResult.column === columnRule.column;
                                  return (
                                    <th
                                      key={colResult.column}
                                      scope="col"
                                      className={`whitespace-nowrap px-2 py-1 ${
                                        isCurrent
                                          ? 'font-semibold text-indigo-800'
                                          : 'font-medium text-slate-600'
                                      }`}
                                    >
                                      {colResult.column}
                                      {isCurrent && (
                                        <>
                                          {' '}
                                          <span className="sr-only">(current column)</span>
                                        </>
                                      )}
                                    </th>
                                  );
                                })}
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                              {Array.from(
                                {
                                  length: Math.min(
                                    3,
                                    previewResponse.columns[0]?.samples.length ?? 0,
                                  ),
                                },
                                (_, rowIdx) => (
                                  <tr key={rowIdx}>
                                    {previewResponse.columns.map((colResult) => {
                                      const sample = colResult.samples[rowIdx];
                                      const display = colResult.dropped
                                        ? 'dropped'
                                        : sample?.output === null || sample?.output === undefined
                                          ? 'NULL'
                                          : sample.output;
                                      const isCurrent = colResult.column === columnRule.column;
                                      return (
                                        <td
                                          key={colResult.column}
                                          className={`whitespace-nowrap px-2 py-1 ${
                                            isCurrent
                                              ? 'font-semibold text-indigo-800'
                                              : 'text-slate-700'
                                          }`}
                                          title={`${colResult.column}: ${display}`}
                                        >
                                          {display}
                                        </td>
                                      );
                                    })}
                                  </tr>
                                ),
                              )}
                            </tbody>
                          </table>
                        </ScrollableRegion>
                      </div>
                    )}
                  </div>
                )
              ) : (
                <LoadingStatus as="p" className="text-xs text-slate-500">
                  Loading sample preview…
                </LoadingStatus>
              )}
            </div>
          </div>
        ) : undefined
      }
    >
      {/* Workspace Preset */}
      <div className="space-y-1.5">
        <label htmlFor={presetSelectId} className="block text-xs font-medium text-slate-700">
          Workspace preset
        </label>
        <div className="flex items-center gap-2">
          <Select
            ref={presetSelectRef}
            id={presetSelectId}
            disabled={!editable}
            value={columnRule.preset_id ?? ''}
            onChange={(e) => handlePresetChange(e.target.value)}
            className="flex-1 min-w-0 rounded-md px-2.5 py-1.5 text-xs"
          >
            <option value="">Custom / no preset</option>
            <TransformPresetOptions presets={presets} />
          </Select>
          {canAuthor && editable && (
            <OutlinedButton
              ref={savePresetButtonRef}
              type="button"
              onClick={openSavePresetForm}
              className="inline-flex shrink-0 items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium whitespace-nowrap"
            >
              <BookmarkPlus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              Save as preset
            </OutlinedButton>
          )}
        </div>

        {activePreset && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px] text-slate-600">
            <span className="min-w-0 flex-1 truncate" title={activePreset.description}>
              {activePreset.built_in ? 'Built-in preset' : 'Custom preset'}
              {activePreset.description ? ` · ${activePreset.description}` : ''}
            </span>
            {canAuthor && editable && !activePreset.built_in && (
              <>
                <button
                  ref={editPresetButtonRef}
                  type="button"
                  aria-label={`Edit preset ${activePreset.name}`}
                  disabled={effectiveConfirmingDelete || deletePreset.isPending}
                  onClick={openEditPresetForm}
                  className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
                >
                  <Pencil className="h-3 w-3" aria-hidden="true" />
                  Edit
                </button>
                <InlineConfirmAction
                  confirming={effectiveConfirmingDelete}
                  onConfirmingChange={(next) => {
                    setPresetError(null);
                    if (next) {
                      setPresetFormMode(null);
                    }
                    setIsConfirmingDelete(next);
                  }}
                  triggerLabel="Delete"
                  triggerIcon={<Trash2 className="h-3 w-3" aria-hidden="true" />}
                  triggerDisabled={deletePreset.isPending}
                  confirmLabel="Confirm delete"
                  confirmPendingLabel="Deleting…"
                  cancelLabel="Cancel"
                  confirmGroupLabel={`Confirm delete preset ${activePreset.name}`}
                  confirmSummary={
                    <span className="min-w-0 text-[11px] leading-tight text-rose-900">
                      Removes preset across workspace
                    </span>
                  }
                  pending={deletePreset.isPending}
                  onConfirm={handleDeleteActivePreset}
                  fallbackFocusRef={presetSelectRef}
                  triggerClassName="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                  confirmGroupClassName="order-last basis-full w-full rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 flex flex-wrap items-center justify-between gap-2"
                  confirmClassName="rounded-full bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
                  cancelClassName="rounded-full border border-outline bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                />
              </>
            )}
          </div>
        )}

        {presetError && !presetFormMode && (
          <p role="alert" className="text-xs text-rose-700">
            {presetError}
          </p>
        )}

        {/* Inline Save / Edit Preset Form */}
        {presetFormMode && (
          <form
            onSubmit={(e) => void handlePresetFormSubmit(e)}
            data-testid="preset-save-form"
            className="mt-2 rounded-lg border border-indigo-200 bg-indigo-50/50 p-3 space-y-2"
          >
            <p className="text-xs font-semibold text-indigo-950">
              {presetFormMode === 'edit' ? 'Update custom preset' : 'Save as workspace preset'}
            </p>
            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-slate-700">
                Preset name
                <TextInput
                  value={presetName}
                  onChange={(e) => setPresetName(e.target.value)}
                  placeholder="e.g., Clinical DOB ±60d"
                  className="mt-0.5 w-full rounded-md px-2 py-1 text-xs"
                />
              </label>
            </div>
            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-slate-700">
                Description (optional)
                <TextInput
                  value={presetDescription}
                  onChange={(e) => setPresetDescription(e.target.value)}
                  placeholder="Short governance note"
                  className="mt-0.5 w-full rounded-md px-2 py-1 text-xs"
                />
              </label>
            </div>
            {formPresetError && (
              <p role="alert" className="text-xs text-rose-700">
                {formPresetError}
              </p>
            )}
            <div className="flex items-center justify-end gap-2 pt-1">
              <OutlinedButton
                type="button"
                onClick={() => {
                  const target =
                    presetFormMode === 'edit'
                      ? (editPresetButtonRef.current ?? closeButtonRef.current)
                      : (savePresetButtonRef.current ?? closeButtonRef.current);
                  setPresetFormMode(null);
                  setPresetError(null);
                  target?.focus();
                }}
                className="rounded-md px-2.5 py-1 text-xs"
              >
                Cancel
              </OutlinedButton>
              <ActionButton
                type="submit"
                disabled={
                  createPreset.isPending || updatePreset.isPending || hasActiveLinkGroupError
                }
                className="rounded-md px-2.5 py-1 text-xs"
              >
                {presetFormMode === 'edit' ? 'Save changes' : 'Create preset'}
              </ActionButton>
            </div>
          </form>
        )}
      </div>

      {/* Action */}
      <div className="space-y-1.5">
        <label htmlFor={actionSelectId} className="block text-xs font-medium text-slate-700">
          Action
        </label>
        <Select
          id={actionSelectId}
          disabled={!editable}
          value={columnRule.action}
          onChange={(e) => handleActionChange(e.target.value as ColumnAction)}
          className="w-full rounded-md px-2.5 py-1.5 text-xs"
        >
          {POLICY_COLUMN_ACTIONS.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </Select>
      </div>

      {/* Key name (tokenize, fake, date_shift) */}
      {actionSupportsKeyName(columnRule.action) && (
        <div className="space-y-1.5">
          <label htmlFor={keyInputId} className="block text-xs font-medium text-slate-700">
            Key name
          </label>
          {canReadKeys ? (
            <Select
              id={keyInputId}
              disabled={!editable}
              value={columnRule.key_name ?? ''}
              onChange={(e) =>
                onUpdateColumn({ key_name: e.target.value || null, preset_id: null })
              }
              className="w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
            >
              <option value="">Select key…</option>
              {columnRule.key_name &&
                !tokenizationKeys.some((k) => k.name === columnRule.key_name) && (
                  <option value={columnRule.key_name}>{columnRule.key_name} (unregistered)</option>
                )}
              {tokenizationKeys.map((k) => (
                <option key={k.id} value={k.name}>
                  {k.name} (v{k.version})
                </option>
              ))}
            </Select>
          ) : (
            <TextInput
              id={keyInputId}
              disabled={!editable}
              value={columnRule.key_name ?? ''}
              onChange={(e) =>
                onUpdateColumn({ key_name: e.target.value || null, preset_id: null })
              }
              placeholder="patient-token-key"
              className="w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
            />
          )}
        </div>
      )}

      {/* Action-specific parameters */}
      <LeafActionParamsEditor
        action={columnRule.action}
        params={params}
        editable={editable}
        maxKeepLast={maxKeepLast}
        isLowerEnvPhiDirect={isLowerEnvPhiDirect}
        variant="column"
        onChangeParams={updateParams}
        bucketDraft={{
          displayedValue: displayedBucketWidth,
          onChange: (raw) => {
            setBucketWidthDraft({ source: draftSourceKey, value: raw });
            const trimmed = raw.trim();
            if (!/^\d+$/.test(trimmed)) return;
            const parsed = Number.parseInt(trimmed, 10);
            if (parsed >= 2 && parsed !== currentBucketWidth) {
              updateParams({ mode: { bucket: parsed } });
            }
          },
          onBlur: () => {
            const parsed = parseIntegerDraft(displayedBucketWidth);
            setBucketWidthDraft(null);
            if (parsed === null) return;
            const clamped = Math.max(2, parsed);
            if (clamped !== currentBucketWidth) {
              updateParams({ mode: { bucket: clamped } });
            }
          },
        }}
        fakeExtra={
          <div className="space-y-1.5">
            <FormField label="Link group" error={linkGroupError} className="space-y-1">
              {(controlProps) => (
                <ClearableTextInput
                  {...controlProps}
                  disabled={!editable}
                  list={linkGroupDatalistId}
                  value={linkGroupInputValue}
                  maxLength={64}
                  placeholder="e.g. patient_identity"
                  clearLabel="Clear link group"
                  clearButtonContent="Clear"
                  containerClassName="mt-1"
                  onChange={(e) => {
                    const raw = e.target.value;
                    const trimmed = raw.trim();
                    if (!trimmed) {
                      clearInvalidLinkGroupDraft();
                      updateParams({ ...params, link_group: undefined });
                      return;
                    }
                    if (validateLinkGroupName(trimmed) === null) {
                      clearInvalidLinkGroupDraft();
                      updateParams({ ...params, link_group: trimmed });
                    } else {
                      setInvalidLinkGroupDraft({
                        source: draftSourceKey,
                        value: raw,
                      });
                    }
                  }}
                  onClear={() => {
                    clearInvalidLinkGroupDraft();
                    updateParams({ ...params, link_group: undefined });
                  }}
                  className="rounded-md px-2.5 py-1.5 font-mono text-xs"
                  clearButtonClassName="rounded-md"
                >
                  <datalist id={linkGroupDatalistId}>
                    {existingLinkGroups.map((group) => (
                      <option key={group} value={group} />
                    ))}
                  </datalist>
                </ClearableTextInput>
              )}
            </FormField>

            {!linkGroupError && activeLinkGroup && siblingLinkedColumns.length > 0 && (
              <div className="space-y-1.5" data-testid="link-group-siblings">
                <p className="text-[11px] text-slate-600">
                  Shares entity seed with {siblingLinkedColumns.length} other{' '}
                  {siblingLinkedColumns.length === 1 ? 'column' : 'columns'} in{' '}
                  <span className="font-mono">
                    {tableRule.schema_name}.{tableRule.table_name}
                  </span>
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {siblingLinkedColumns.map((sibling) => (
                    <span
                      key={sibling}
                      className="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-[11px] text-slate-700"
                    >
                      {sibling}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {!linkGroupError && activeLinkGroup && siblingLinkedColumns.length === 0 && (
              <p className="text-[11px] text-slate-500">
                Assign{' '}
                <code className="font-mono font-medium text-slate-700">{activeLinkGroup}</code> to
                other fake columns in{' '}
                <span className="font-mono">
                  {tableRule.schema_name}.{tableRule.table_name}
                </span>{' '}
                to share an entity seed.
              </p>
            )}

            {!linkGroupError && !activeLinkGroup && (
              <p className="text-[11px] text-slate-500">
                Optional. Columns with the same link group emit coherent synthetic identities per
                row.
              </p>
            )}
          </div>
        }
      />

      {columnRule.action === 'cast' && (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-slate-700">
              Target logical type
              <Select
                disabled={!editable}
                value={cTypeKey}
                onChange={(e) => {
                  const val = e.target.value as CastTypeKey;
                  if (!val) {
                    updateParams(null);
                  } else if (val === 'decimal') {
                    updateParams({ target_type: { decimal: currentDecimal } });
                  } else if (val === 'fixed_size_binary') {
                    updateParams({ target_type: { fixed_size_binary: currentFixedLen } });
                  } else {
                    updateParams({ target_type: val });
                  }
                }}
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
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
              <label className="block text-xs font-medium text-slate-700">
                Precision
                <TextInput
                  disabled={!editable}
                  type="number"
                  min={1}
                  max={38}
                  value={displayedPrecision}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setPrecisionDraft({ source: draftSourceKey, value: raw });
                    const trimmed = raw.trim();
                    if (!/^\d+$/.test(trimmed)) return;
                    const parsed = Number.parseInt(trimmed, 10);
                    if (parsed >= 1 && parsed <= 38 && parsed !== currentDecimal.precision) {
                      const nextScale = Math.min(currentDecimal.scale, parsed);
                      if (nextScale !== currentDecimal.scale) {
                        setScaleDraft(null);
                      }
                      updateParams({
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
                    if (
                      clamped !== currentDecimal.precision ||
                      nextScale !== currentDecimal.scale
                    ) {
                      updateParams({
                        target_type: {
                          decimal: {
                            precision: clamped,
                            scale: nextScale,
                          },
                        },
                      });
                    }
                  }}
                  className="mt-1 w-full rounded-md px-2 py-1 text-xs"
                />
              </label>
              <label className="block text-xs font-medium text-slate-700">
                Scale
                <TextInput
                  disabled={!editable}
                  type="number"
                  min={0}
                  max={currentDecimal.precision}
                  value={displayedScale}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setScaleDraft({ source: draftSourceKey, value: raw });
                    const trimmed = raw.trim();
                    if (!/^\d+$/.test(trimmed)) return;
                    const parsed = Number.parseInt(trimmed, 10);
                    if (
                      parsed >= 0 &&
                      parsed <= currentDecimal.precision &&
                      parsed !== currentDecimal.scale
                    ) {
                      updateParams({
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
                      updateParams({
                        target_type: {
                          decimal: {
                            precision: currentDecimal.precision,
                            scale: clamped,
                          },
                        },
                      });
                    }
                  }}
                  className="mt-1 w-full rounded-md px-2 py-1 text-xs"
                />
              </label>
            </div>
          )}
          {cTypeKey === 'fixed_size_binary' && (
            <label className="block text-xs font-medium text-slate-700">
              Byte length
              <TextInput
                disabled={!editable}
                type="number"
                min={1}
                value={displayedFixedLen}
                onChange={(e) => {
                  const raw = e.target.value;
                  setFixedLenDraft({ source: draftSourceKey, value: raw });
                  const trimmed = raw.trim();
                  if (!/^\d+$/.test(trimmed)) return;
                  const parsed = Number.parseInt(trimmed, 10);
                  if (parsed >= 1 && parsed !== currentFixedLen) {
                    updateParams({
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
                    updateParams({
                      target_type: {
                        fixed_size_binary: clamped,
                      },
                    });
                  }
                }}
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
              />
            </label>
          )}
        </div>
      )}

      {isSemiStructured && (
        <div data-testid="semi-structured-path-rules" className="space-y-4">
          {/* Path Rules Header */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-600">
                  Path rules
                </span>
                <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700">
                  {currentPathRules.length} {currentPathRules.length === 1 ? 'rule' : 'rules'}
                </span>
              </div>
              {editable && (
                <OutlinedButton
                  ref={addPathRuleButtonRef}
                  type="button"
                  data-testid="add-path-rule-button"
                  onClick={handleAddPathRule}
                  className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  Add rule
                </OutlinedButton>
              )}
            </div>
            <p className="text-[11px] text-slate-500">
              Evaluated in order using{' '}
              {columnRule.action === 'json_mask'
                ? 'JSONPath (e.g. $.patient.ssn)'
                : 'XPath (e.g. /record/patient/ssn)'}
              . Nested semi-structured rules are not allowed.
            </p>
          </div>

          {/* Ordered Path Rule Cards */}
          <div className="space-y-2.5">
            {currentPathRules.map((sub, idx) => {
              const subParams = sub.transform_params ?? null;
              const trimmedPath = sub.path.trim();
              const pathSyntaxHint =
                trimmedPath.length === 0
                  ? 'Path expression is required.'
                  : columnRule.action === 'json_mask' && !trimmedPath.startsWith('$')
                    ? 'JSONPath must start with `$`.'
                    : columnRule.action === 'xml_mask' && !trimmedPath.startsWith('/')
                      ? 'XPath must start with `/`.'
                      : null;

              return (
                <div
                  key={`path-rule-${idx}`}
                  data-testid={`path-rule-${idx}`}
                  className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-700">
                      #{idx + 1}
                    </span>
                    {editable && (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          aria-label={`Move path rule ${idx + 1} up`}
                          disabled={idx === 0}
                          onClick={() => handleMovePathRule(idx, -1)}
                          className="rounded p-1 text-slate-500 hover:bg-slate-200/70 hover:text-slate-800 disabled:opacity-35"
                        >
                          <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Move path rule ${idx + 1} down`}
                          disabled={idx === currentPathRules.length - 1}
                          onClick={() => handleMovePathRule(idx, 1)}
                          className="rounded p-1 text-slate-500 hover:bg-slate-200/70 hover:text-slate-800 disabled:opacity-35"
                        >
                          <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          ref={getPathRuleDeleteBtnRef(idx)}
                          type="button"
                          aria-label={`Delete path rule ${idx + 1}`}
                          disabled={currentPathRules.length <= 1}
                          onClick={() => handleDeletePathRule(idx)}
                          className="rounded p-1 text-slate-500 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-35"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="space-y-1">
                    <label className="block text-[11px] font-medium text-slate-700">
                      {columnRule.action === 'json_mask'
                        ? 'JSONPath expression'
                        : 'XPath expression'}
                      <TextInput
                        disabled={!editable}
                        value={sub.path}
                        placeholder={
                          columnRule.action === 'json_mask'
                            ? '$.patient.ssn'
                            : '/record/patient/ssn'
                        }
                        onChange={(e) => handleUpdatePathRule(idx, { path: e.target.value })}
                        className="mt-1 w-full rounded-md bg-white px-2.5 py-1.5 font-mono text-xs"
                      />
                    </label>
                    {pathSyntaxHint && (
                      <p role="alert" className="text-[11px] text-rose-700">
                        {pathSyntaxHint}
                      </p>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <label className="block text-[11px] font-medium text-slate-700">
                      Leaf action
                      <Select
                        disabled={!editable}
                        value={sub.action}
                        onChange={(e) =>
                          handleUpdatePathRule(idx, {
                            action: e.target.value as ColumnAction,
                          })
                        }
                        className="mt-1 w-full rounded-md bg-white px-2 py-1.5 text-xs"
                      >
                        {LEAF_COLUMN_ACTIONS.map((leaf) => (
                          <option key={leaf} value={leaf}>
                            {leaf}
                          </option>
                        ))}
                      </Select>
                    </label>

                    {actionSupportsKeyName(sub.action) && (
                      <label className="block text-[11px] font-medium text-slate-700">
                        Key reference
                        {tokenizationKeys.length > 0 ? (
                          <Select
                            disabled={!editable}
                            value={sub.key_name ?? ''}
                            onChange={(e) =>
                              handleUpdatePathRule(idx, {
                                key_name: e.target.value || undefined,
                              })
                            }
                            className="mt-1 w-full rounded-md bg-white px-2 py-1.5 text-xs"
                          >
                            <option value="">Default preview key</option>
                            {tokenizationKeys.map((k) => (
                              <option key={k.id} value={k.name}>
                                {k.name}
                              </option>
                            ))}
                          </Select>
                        ) : (
                          <TextInput
                            disabled={!editable}
                            value={sub.key_name ?? ''}
                            placeholder="patient-key"
                            onChange={(e) =>
                              handleUpdatePathRule(idx, {
                                key_name: e.target.value.trim() || undefined,
                              })
                            }
                            className="mt-1 w-full rounded-md bg-white px-2 py-1.5 font-mono text-xs"
                          />
                        )}
                      </label>
                    )}
                  </div>

                  {/* Leaf-specific inline parameters */}
                  <LeafActionParamsEditor
                    action={sub.action}
                    params={subParams}
                    editable={editable}
                    maxKeepLast={maxKeepLast}
                    isLowerEnvPhiDirect={isLowerEnvPhiDirect}
                    variant="path"
                    onChangeParams={(next) =>
                      handleUpdatePathRule(idx, { transform_params: next ?? undefined })
                    }
                  />
                </div>
              );
            })}
          </div>

          {/* Parse Error Fallback Selector */}
          <div className="space-y-1.5 border-t border-slate-200 pt-3">
            <label className="block text-xs font-medium text-slate-700">
              Parse error fallback
              <Select
                data-testid="parse-error-fallback-select"
                disabled={!editable}
                value={currentParseErrorFallback}
                onChange={(e) =>
                  updateSemiStructuredParams(currentPathRules, e.target.value as ParseErrorFallback)
                }
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
              >
                {PARSE_ERROR_FALLBACKS.map((fb) => {
                  const disabledOption =
                    (isLowerEnvSensitive && fb === 'keep') || (isLowerEnvSecret && fb === 'redact');
                  return (
                    <option key={fb} value={fb} disabled={disabledOption}>
                      {formatParseErrorFallback(fb)}
                      {disabledOption ? ' (blocked in lower-env)' : ''}
                    </option>
                  );
                })}
              </Select>
            </label>
            {isLowerEnvSensitive && (
              <p className="text-[11px] text-slate-500">
                In <span className="font-mono">lower-env</span>, raw passthrough on parse errors is
                blocked for sensitive columns.
              </p>
            )}
          </div>
        </div>
      )}
      {(columnRule.action === 'keep' ||
        columnRule.action === 'null' ||
        columnRule.action === 'drop') && (
        <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
          No additional transform parameters for action{' '}
          <code className="font-mono font-semibold text-slate-800">{columnRule.action}</code>.
        </p>
      )}
    </ModalDialog>
  );
}
