import {
  Fragment,
  memo,
  useCallback,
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
  ArrowUpRight,
  BookmarkPlus,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  Info,
  Lock,
  Pencil,
  Plus,
  Trash,
  TriangleExclamationPoint,
  X,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  useCreateTransformPreset,
  useDeleteTransformPreset,
  useUpdateTransformPreset,
} from '../api/hooks';
import type {
  CatalogTable,
  ClassificationLabel,
  ColumnAction,
  ColumnPreviewResult,
  CsvDefaultRuleParam,
  CsvIndexRuleParam,
  NoMatchFallback,
  NullReferenceBehavior,
  ParseErrorFallback,
  PathRuleParam,
  PolicyColumnRule,
  PolicyEnvironment,
  PolicyTableRule,
  PolicyVirtualForeignKey,
  RegexCaptureGroupParam,
  RegexRuleParam,
  RowColumnOverrideSpec,
  TransformParams,
  TransformPresetRecord,
} from '../api/types';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useSession } from '../context/SessionContext';
import { ActionGuardrailField } from './ActionGuardrailField';
import { diffPathRules } from '../lib/policyDiff';
import {
  formatLowerEnvBlockedHint,
  getLowerEnvForbiddenActionReason,
  getLowerEnvForbiddenActions,
  getLowerEnvRecommendedSafeAction,
  getPresetLowerEnvBlockReason,
  isLowerEnvActionForbiddenWithParams,
} from '../lib/lowerEnvGuardrails';
import { POLICY_COLUMN_ACTIONS, POLICY_ROW_OVERRIDE_ACTIONS } from '../lib/policyJson';
import { isModifiedClick, serializeRoute } from '../lib/router';
import { validateAlgebraicExpression, validateCrossTableSumConfig } from '../lib/algebraicParser';
import { validateTemplateExpression } from '../lib/templateParser';
import {
  useDismissFocusRestore,
  useListRemovalFocus,
  useListReorderFocus,
} from '../lib/useDismissFocusRestore';
import { useTokenizationKeyPicker } from '../lib/useTokenizationKeyPicker';
import {
  actionSupportsConsistentWith,
  actionSupportsKeyName,
  allowedLowerEnvLeafActions,
  allowedRegexGroupActions,
  applyPresetTransformParams,
  applyRuleActionChange,
  compactRowOverride,
  compileRustRegexForJs,
  defaultCsvIndexRule,
  defaultCsvIndexRules,
  defaultPathRuleForAction,
  defaultPathRulesForAction,
  defaultRegexCaptureGroup,
  defaultRegexRules,
  formatNoMatchFallback,
  formatParseErrorFallback,
  getConsistentWithFromParams,
  getFindAndReplaceValidationError,
  inspectRegexPattern,
  isLowerEnvLeafActionBlocked,
  LEAF_COLUMN_ACTIONS,
  NO_MATCH_FALLBACKS,
  PARSE_ERROR_FALLBACKS,
  sanitizeTransformParamsForAction,
  seedTransformParamsForAction,
  stripConsistentWithFromParams,
  validateLinkGroupName,
} from '../lib/transformParams';
import {
  ActionButton,
  Checkbox,
  ClearableTextInput,
  focusFieldById,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  ReorderButtons,
  Select,
  TextInput,
  Heading,
} from './FormControls';
import { InlineConfirmAction } from './InlineConfirmAction';
import {
  KeyReferenceField,
  LeafTransformParamsEditor,
  type TableColumnOption,
} from './LeafTransformParamsEditor';
import { LoadingStatus } from './LiveStatusRegion';
import {
  buildNumericTransformParams,
  buildParentCatalogColumnsMap,
  discoverParentJoinOptions,
  formatNumericTableKey,
  getChildNumericColumns,
  NumericRuleEditorSection,
  resolveEffectiveChildColumn,
  type NumericRuleDraftValues,
  type NumericRuleMode,
} from './NumericRuleEditorSection';
import { SlideOverDrawer } from './SlideOverDrawer';
import { ScrollableRegion } from './ScrollableRegion';
import { ClassificationBadge } from './StatusBadge';
import { QueryBackedSelect, type PickerQueryStatus } from './PickerQueryState';
import { TemplateEditorSection } from './TemplateEditorSection';
import { TransformPresetOptions } from './TransformPresetOptions';
import { useColumnPreview } from './useColumnPreview';
import type { TablePreviewStatus } from './useTablePreview';

export interface ConditionalOverrideDrawerConfig {
  /** 0-based index into `tableRule.rows` being edited. */
  rowRuleIndex: number;
  /** Current `when` predicate expression for the row rule. */
  predicate: string;
  /** Normalized override specification for `columnRule.column`. */
  override: RowColumnOverrideSpec;
  /** Other columns on the same row rule whose overrides share this `when` predicate. */
  siblingColumns?: readonly string[];
  /** Commit the updated predicate and override spec back to the policy definition. */
  onApply: (nextPredicate: string, nextOverride: RowColumnOverrideSpec) => void;
}

const EMPTY_STRING_LIST: string[] = [];

export interface TransformPresetDrawerProps {
  policyId: string;
  snapshotId: string | null;
  environment: PolicyEnvironment;
  tableRule: PolicyTableRule;
  columnRule: PolicyColumnRule;
  presets: readonly TransformPresetRecord[];
  presetsQueryStatus?: PickerQueryStatus;
  editable: boolean;
  canAuthor: boolean;
  canPreview: boolean;
  onUpdateColumn: (patch: Partial<PolicyColumnRule>) => void;
  onClose: () => void;
  /** Optional navigation handler to open the top-level Transform Presets screen (`/presets`). */
  onManagePresets?: () => void;
  /** Optional fallback element to focus on close when the original trigger is unavailable. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** When provided, opens the drawer in conditional row override mode. */
  conditionalOverride?: ConditionalOverrideDrawerConfig;
  /**
   * When true, renders as a non-blocking docked side panel beside a live preview grid
   * instead of a modal SlideOverDrawer backdrop.
   */
  docked?: boolean;
  /** Live health status of the adjacent table preview when `docked` is true. */
  previewStatus?: TablePreviewStatus;
  /** Live column preview result from the adjacent table preview when `docked` is true. */
  dockedPreviewColumnResult?: ColumnPreviewResult | null;
  /** Optional full catalog column list for this table (including hidden/unselected columns). */
  catalogColumns?: readonly TableColumnOption[];
  /** Optional catalog classification labels by column name (used for template & numeric lower-env guardrails). */
  catalogClassifications?: ReadonlyMap<string, ClassificationLabel>;
  /** All policy tables (used for `cross_table_sum` child table discovery and validation). */
  allTables?: readonly PolicyTableRule[];
  /** Catalog tables keyed by `schema.table` (used for `cross_table_sum` FK discovery and numeric types). */
  catalogTables?: ReadonlyMap<string, CatalogTable>;
  /** Policy-scoped virtual foreign keys (used for `cross_table_sum` join discovery). */
  virtualForeignKeys?: readonly PolicyVirtualForeignKey[];
}

const INVALID_LINK_GROUP_PRESET_ERROR = 'Fix the invalid link group before saving this preset.';
const INVALID_LINK_GROUP_OVERRIDE_ERROR =
  'Fix the invalid link group before applying this override.';

function cloneParams(params: TransformParams | null | undefined): TransformParams | null {
  if (!params) return null;
  return structuredClone(params);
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

interface RegexPreviewSegment {
  text: string;
  groupIndex: number | null;
}

function buildRegexBeforeSegments(
  input: string,
  rules: readonly RegexRuleParam[],
  replaceAll: boolean,
): RegexPreviewSegment[] {
  for (const rule of rules) {
    const inspection = inspectRegexPattern(rule.pattern);
    if (!inspection.valid) continue;
    const re = compileRustRegexForJs(rule.pattern, replaceAll ? 'gd' : 'd');
    if (!re) continue;
    const matches: RegExpExecArray[] = [];
    if (replaceAll) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(input)) !== null) {
        matches.push(m);
        if (m[0].length === 0) {
          re.lastIndex += 1;
        }
      }
    } else {
      const m = re.exec(input);
      if (m) matches.push(m);
    }
    if (matches.length === 0) continue;

    const segments: RegexPreviewSegment[] = [];
    let cursor = 0;
    for (const m of matches) {
      const indices = (m as RegExpExecArray & { indices?: ([number, number] | undefined)[] })
        .indices;
      if (!indices) continue;
      for (let gIdx = 0; gIdx < rule.groups.length; gIdx += 1) {
        const captureIdx = inspection.topLevelCaptureIndices[gIdx];
        const span = captureIdx !== undefined ? indices[captureIdx] : undefined;
        if (!span) continue;
        const [start, end] = span;
        if (start < cursor) continue;
        if (start > cursor) {
          segments.push({ text: input.slice(cursor, start), groupIndex: null });
        }
        segments.push({ text: input.slice(start, end), groupIndex: gIdx });
        cursor = end;
      }
    }
    if (cursor < input.length) {
      segments.push({ text: input.slice(cursor), groupIndex: null });
    }
    if (segments.some((s) => s.groupIndex !== null)) {
      return segments;
    }
  }
  return [{ text: input, groupIndex: null }];
}

function buildRegexAfterSegments(
  after: string,
  beforeSegments: readonly RegexPreviewSegment[],
): RegexPreviewSegment[] {
  if (!beforeSegments.some((s) => s.groupIndex !== null)) {
    return [{ text: after, groupIndex: null }];
  }
  const result: RegexPreviewSegment[] = [];
  let cursor = 0;
  for (let i = 0; i < beforeSegments.length; i += 1) {
    const seg = beforeSegments[i]!;
    if (seg.groupIndex === null) {
      if (!seg.text) continue;
      const found = after.indexOf(seg.text, cursor);
      if (found === -1) {
        return [{ text: after, groupIndex: null }];
      }
      if (found > cursor) {
        const prevGroup = result.at(-1);
        if (prevGroup && prevGroup.groupIndex !== null) {
          prevGroup.text += after.slice(cursor, found);
        } else {
          result.push({ text: after.slice(cursor, found), groupIndex: null });
        }
      }
      result.push({ text: seg.text, groupIndex: null });
      cursor = found + seg.text.length;
    } else {
      const nextLiteral = beforeSegments.slice(i + 1).find((s) => s.groupIndex === null && s.text);
      if (nextLiteral) {
        const found = after.indexOf(nextLiteral.text, cursor);
        if (found === -1) {
          return [{ text: after, groupIndex: null }];
        }
        result.push({ text: after.slice(cursor, found), groupIndex: seg.groupIndex });
        cursor = found;
      } else {
        result.push({ text: after.slice(cursor), groupIndex: seg.groupIndex });
        cursor = after.length;
      }
    }
  }
  if (cursor < after.length) {
    result.push({ text: after.slice(cursor), groupIndex: null });
  }
  return result;
}

const CSV_CUSTOM_SENTINEL = '__custom__';

const CSV_DELIMITER_PRESETS = [
  { value: ',', label: 'Comma (,)' },
  { value: '\t', label: 'Tab (TAB)' },
  { value: '|', label: 'Pipe (|)' },
  { value: ';', label: 'Semicolon (;)' },
] as const;

const CSV_QUOTE_PRESETS = [
  { value: '"', label: 'Double quote (")' },
  { value: "'", label: "Single quote (')" },
  { value: '', label: 'Disabled (no quoting)' },
] as const;

const CSV_DELIMITER_PRESET_VALUES = new Set<string>(CSV_DELIMITER_PRESETS.map((p) => p.value));
const CSV_QUOTE_PRESET_VALUES = new Set<string>(CSV_QUOTE_PRESETS.map((p) => p.value));

function isControlCharacter(ch: string): boolean {
  return /^\p{Cc}$/u.test(ch);
}

function getCsvDelimiterValidationError(delimiter: string): string | null {
  const chars = [...delimiter];
  if (chars.length !== 1) {
    return 'Must be a single non-control character (or tab).';
  }
  const ch = chars[0]!;
  if (ch !== '\t' && (isControlCharacter(ch) || ch === '\r' || ch === '\n')) {
    return 'Must be a single non-control character (or tab).';
  }
  return null;
}

function getCsvQuoteValidationError(quoteChar: string, delimiter: string): string | null {
  if (quoteChar === '') {
    return null;
  }
  const chars = [...quoteChar];
  if (chars.length !== 1) {
    return 'Must be a single non-control character.';
  }
  const ch = chars[0]!;
  if (isControlCharacter(ch) || ch === '\r' || ch === '\n') {
    return 'Must be a single non-control character.';
  }
  if (ch === delimiter) {
    return 'Quote character must differ from delimiter.';
  }
  return null;
}

export const TransformPresetDrawer = memo(function TransformPresetDrawer({
  policyId,
  snapshotId,
  environment,
  tableRule,
  columnRule,
  presets,
  presetsQueryStatus,
  editable: editableProp,
  canAuthor,
  canPreview,
  onUpdateColumn,
  onClose,
  onManagePresets,
  returnFocusRef,
  conditionalOverride,
  docked = false,
  previewStatus = 'live',
  dockedPreviewColumnResult = null,
  catalogColumns,
  catalogClassifications,
  allTables,
  catalogTables,
  virtualForeignKeys,
}: TransformPresetDrawerProps) {
  const isTablePreserved = tableRule.mode === 'preserve_destination';
  const editable = editableProp && !isTablePreserved;
  const isOverrideMode = Boolean(conditionalOverride);
  const titleId = useId();
  const dockedAsideRef = useRef<HTMLElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const cancelOverrideButtonRef = useRef<HTMLButtonElement | null>(null);
  const keepEditingButtonRef = useRef<HTMLButtonElement | null>(null);
  const presetSelectRef = useRef<HTMLSelectElement | null>(null);
  const savePresetButtonRef = useRef<HTMLButtonElement | null>(null);
  const editPresetButtonRef = useRef<HTMLButtonElement | null>(null);
  const addPathRuleButtonRef = useRef<HTMLButtonElement | null>(null);
  const addCsvRuleButtonRef = useRef<HTMLButtonElement | null>(null);
  const addRegexRuleButtonRef = useRef<HTMLButtonElement | null>(null);
  const prevRegexSampleBtnRef = useRef<HTMLButtonElement | null>(null);
  const nextRegexSampleBtnRef = useRef<HTMLButtonElement | null>(null);
  const pendingRegexPagerFocusRef = useRef<'prev' | 'next' | null>(null);
  const predicateInputId = useId();
  const presetSelectId = useId();
  const presetBlockAlertId = useId();
  const presetFormId = useId();
  const presetNameInputId = useId();
  const payloadPreviewPanelId = useId();
  const actionSelectId = useId();
  const keyInputId = useId();
  const linkGroupInputId = useId();
  const linkGroupDatalistId = useId();
  const pathRuleIdPrefix = useId();
  const csvRuleIdPrefix = useId();
  const regexRuleIdPrefix = useId();

  const [draftPredicate, setDraftPredicate] = useState(conditionalOverride?.predicate ?? '');
  const [draftOverride, setDraftOverride] = useState<RowColumnOverrideSpec>(
    () =>
      conditionalOverride?.override ?? {
        action: columnRule.action,
        key_name: columnRule.key_name ?? null,
        transform_params: cloneParams(columnRule.transform_params),
        preset_id: columnRule.preset_id ?? null,
      },
  );
  const [predicateError, setPredicateError] = useState<string | null>(null);
  const [overrideError, setOverrideError] = useState<string | null>(null);

  const effectiveRule: PolicyColumnRule = useMemo(
    () =>
      isOverrideMode
        ? {
            ...columnRule,
            action: draftOverride.action,
            key_name: draftOverride.key_name ?? null,
            transform_params: draftOverride.transform_params ?? null,
            preset_id: draftOverride.preset_id ?? null,
          }
        : columnRule,
    [isOverrideMode, columnRule, draftOverride],
  );

  const applyRulePatch = (patch: Partial<PolicyColumnRule>) => {
    if (!editable) return;
    if (isOverrideMode) {
      setDraftOverride((prev) => ({
        action: patch.action ?? prev.action,
        key_name: patch.key_name !== undefined ? patch.key_name : prev.key_name,
        transform_params:
          patch.transform_params !== undefined ? patch.transform_params : prev.transform_params,
        preset_id: patch.preset_id !== undefined ? patch.preset_id : prev.preset_id,
      }));
    } else {
      onUpdateColumn(patch);
    }
  };

  const availableTableColumns = useMemo<TableColumnOption[]>(() => {
    const byName = new Map<string, TableColumnOption>();
    for (const col of catalogColumns ?? []) {
      const classification = col.classification ?? catalogClassifications?.get(col.name) ?? null;
      byName.set(col.name, {
        name: col.name,
        dataType: col.dataType,
        ...(classification ? { classification } : {}),
      });
    }
    for (const col of tableRule.columns) {
      const existing = byName.get(col.column);
      const classification =
        col.classification ??
        existing?.classification ??
        catalogClassifications?.get(col.column) ??
        null;
      byName.set(col.column, {
        name: col.column,
        ...(existing?.dataType ? { dataType: existing.dataType } : {}),
        ...(classification ? { classification } : {}),
        action: col.action,
        sequence_group: col.transform_params?.sequence_group ?? null,
        sequence_order: col.transform_params?.sequence_order ?? null,
      });
    }
    return Array.from(byName.values());
  }, [catalogColumns, catalogClassifications, tableRule.columns]);

  const availableActions = isOverrideMode ? POLICY_ROW_OVERRIDE_ACTIONS : POLICY_COLUMN_ACTIONS;
  const lowerEnvForbiddenActions = useMemo(
    () => getLowerEnvForbiddenActions(environment, effectiveRule.classification),
    [environment, effectiveRule.classification],
  );
  const lowerEnvForbiddenSet = useMemo(
    () => new Set<ColumnAction>(lowerEnvForbiddenActions),
    [lowerEnvForbiddenActions],
  );
  const isCurrentActionForbidden = isLowerEnvActionForbiddenWithParams(
    environment,
    effectiveRule.classification,
    effectiveRule.action,
    effectiveRule.transform_params,
  );
  const safeReplacementAction = getLowerEnvRecommendedSafeAction(effectiveRule.classification);
  const blockedActionsHint = formatLowerEnvBlockedHint(lowerEnvForbiddenActions);
  const forbiddenActionReason = isCurrentActionForbidden
    ? getLowerEnvForbiddenActionReason(effectiveRule.action, effectiveRule.classification)
    : null;
  const availablePresets = useMemo(
    () => (isOverrideMode ? presets.filter((p) => p.action !== 'drop') : presets),
    [isOverrideMode, presets],
  );
  const blockedPresetReasons = useMemo(() => {
    const map = new Map<string, string>();
    if (environment !== 'lower-env') return map;
    for (const preset of availablePresets) {
      const reason = getPresetLowerEnvBlockReason(
        environment,
        effectiveRule.classification,
        preset,
      );
      if (reason) {
        map.set(preset.id, reason);
      }
    }
    return map;
  }, [availablePresets, environment, effectiveRule.classification]);

  const { hasPermission } = useSession();
  const announce = useLiveAnnounce();
  const lastAnnouncedPreviewRef = useRef('');
  const canReadKeys = hasPermission('keys:read');
  const { tokenizationKeys, keysQueryStatus } = useTokenizationKeyPicker({
    enabled: canReadKeys,
  });

  const createPreset = useCreateTransformPreset();
  const updatePreset = useUpdateTransformPreset();
  const deletePreset = useDeleteTransformPreset();

  const [presetFormMode, setPresetFormMode] = useState<'create' | 'edit' | null>(null);
  const [presetName, setPresetName] = useState('');
  const [presetDescription, setPresetDescription] = useState('');
  const [presetNameError, setPresetNameError] = useState<string | null>(null);
  const [presetError, setPresetError] = useState<string | null>(null);
  const [isConfirmingDelete, setIsConfirmingDelete] = useState(false);
  const [isConfirmingDiscard, setIsConfirmingDiscard] = useState(false);
  const [payloadPreviewOpen, setPayloadPreviewOpen] = useState(true);
  const [regexSampleIndex, setRegexSampleIndex] = useState(0);
  const [invalidLinkGroupDraft, setInvalidLinkGroupDraft] = useState<{
    source: string;
    value: string;
  } | null>(null);
  const [draftResetVersion, setDraftResetVersion] = useState(0);
  const flushTopLevelDraftsRef = useRef<(() => TransformParams | null) | null>(null);

  const activePreset = useMemo(
    () =>
      effectiveRule.preset_id
        ? (availablePresets.find((p) => p.id === effectiveRule.preset_id) ?? null)
        : null,
    [effectiveRule.preset_id, availablePresets],
  );
  const activePresetBlockReason = activePreset
    ? (blockedPresetReasons.get(activePreset.id) ?? null)
    : null;
  const effectiveConfirmingDelete =
    isConfirmingDelete && Boolean(activePreset && !activePreset.built_in && canAuthor && editable);

  useEffect(() => {
    if (!presetFormMode) return;
    focusFieldById(presetNameInputId);
  }, [presetFormMode, presetNameInputId]);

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
      setPresetNameError(null);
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

  const params = effectiveRule.transform_params ?? null;
  const columnIdentityKey = `${tableRule.schema_name}.${tableRule.table_name}.${effectiveRule.column}`;
  const draftSourceKey = `${columnIdentityKey}:${effectiveRule.action}:${effectiveRule.preset_id ?? ''}:${draftResetVersion}`;

  const supportsLinkGroup =
    effectiveRule.action === 'fake' || effectiveRule.action === 'continuous';
  const activeLinkGroup = supportsLinkGroup ? params?.link_group?.trim() || null : null;
  const activeSequenceGroup =
    effectiveRule.action === 'event_timestamps' &&
    params?.sequence_group?.trim() &&
    params?.sequence_order !== undefined &&
    params?.sequence_order !== null
      ? params.sequence_group.trim()
      : null;
  const activeInvalidLinkGroup =
    supportsLinkGroup && invalidLinkGroupDraft && invalidLinkGroupDraft.source === draftSourceKey
      ? invalidLinkGroupDraft.value
      : null;
  const linkGroupInputValue = activeInvalidLinkGroup ?? params?.link_group ?? '';
  const linkGroupError =
    activeInvalidLinkGroup !== null ? validateLinkGroupName(activeInvalidLinkGroup) : null;
  const hasActiveLinkGroupError = supportsLinkGroup && linkGroupError !== null;
  const activeOverrideError = hasActiveLinkGroupError ? overrideError : null;
  const formPresetError = hasActiveLinkGroupError ? INVALID_LINK_GROUP_PRESET_ERROR : presetError;

  const initialOverridePredicate = conditionalOverride?.predicate ?? '';
  const initialOverrideSpec = conditionalOverride?.override ?? null;
  const siblingOverrideColumns = conditionalOverride?.siblingColumns ?? [];

  const isOverrideDirty = useMemo(() => {
    if (!isOverrideMode || !initialOverrideSpec) return false;
    if (draftPredicate.trim() !== initialOverridePredicate.trim()) return true;
    if (activeInvalidLinkGroup !== null) return true;
    return (
      JSON.stringify(compactRowOverride(draftOverride)) !==
      JSON.stringify(compactRowOverride(initialOverrideSpec))
    );
  }, [
    isOverrideMode,
    initialOverrideSpec,
    initialOverridePredicate,
    draftPredicate,
    activeInvalidLinkGroup,
    draftOverride,
  ]);

  const effectiveConfirmingDiscard = isOverrideMode && isConfirmingDiscard && isOverrideDirty;

  useEffect(() => {
    if (!effectiveConfirmingDiscard) return;
    keepEditingButtonRef.current?.focus();
  }, [effectiveConfirmingDiscard]);

  useEffect(() => {
    if (!effectiveConfirmingDiscard) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setIsConfirmingDiscard(false);
      (cancelOverrideButtonRef.current ?? closeButtonRef.current)?.focus();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [effectiveConfirmingDiscard]);

  const armDockedFocusRestore = useDismissFocusRestore({
    returnFocusRef,
    restoreOnUnmount: docked,
  });

  const armBlockedPresetFocusRestore = useDismissFocusRestore({
    isVisible: Boolean(activePresetBlockReason),
    returnFocusRef: presetSelectRef,
    fallbackRef: closeButtonRef,
    fallbackToMainContent: false,
  });

  const handleRequestClose = useCallback(() => {
    if (isOverrideMode && isOverrideDirty) {
      setIsConfirmingDiscard(true);
      return;
    }
    if (docked) {
      armDockedFocusRestore();
    }
    onClose();
  }, [isOverrideMode, isOverrideDirty, docked, armDockedFocusRestore, onClose]);

  useEffect(() => {
    if (!docked || presetFormMode || effectiveConfirmingDelete || effectiveConfirmingDiscard) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const aside = dockedAsideRef.current;
      if (!aside || !aside.contains(document.activeElement)) return;
      event.preventDefault();
      handleRequestClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [
    docked,
    presetFormMode,
    effectiveConfirmingDelete,
    effectiveConfirmingDiscard,
    handleRequestClose,
  ]);

  const handleKeepEditing = () => {
    setIsConfirmingDiscard(false);
    (cancelOverrideButtonRef.current ?? closeButtonRef.current)?.focus();
  };

  const handleConfirmDiscard = () => {
    setIsConfirmingDiscard(false);
    if (docked) {
      armDockedFocusRestore();
    }
    onClose();
  };

  const existingLinkGroups = useMemo(() => {
    const groups = new Set<string>();
    for (const col of tableRule.columns) {
      if (col.action === effectiveRule.action) {
        const group = col.transform_params?.link_group?.trim();
        if (group) groups.add(group);
      }
    }
    return Array.from(groups).sort();
  }, [tableRule.columns, effectiveRule.action]);

  const siblingLinkedColumns = useMemo(() => {
    if (!activeLinkGroup) return [];
    return tableRule.columns
      .filter(
        (col) =>
          col.column !== effectiveRule.column &&
          col.action === effectiveRule.action &&
          col.transform_params?.link_group?.trim() === activeLinkGroup,
      )
      .map((col) => col.column);
  }, [activeLinkGroup, effectiveRule.action, effectiveRule.column, tableRule.columns]);

  const linkedPreviewColumns = useMemo(() => {
    if (isOverrideMode) return undefined;
    if (activeLinkGroup) {
      const groupCols = tableRule.columns.filter(
        (col) =>
          col.column === effectiveRule.column ||
          (col.action === effectiveRule.action &&
            col.transform_params?.link_group?.trim() === activeLinkGroup),
      );
      const hasActive = groupCols.some((col) => col.column === effectiveRule.column);
      const merged = hasActive
        ? groupCols.map((col) => (col.column === effectiveRule.column ? effectiveRule : col))
        : [...groupCols, effectiveRule];
      return merged.length > 1 ? merged : undefined;
    }
    if (activeSequenceGroup) {
      const groupCols = tableRule.columns.filter(
        (col) =>
          col.column === effectiveRule.column ||
          (col.action === 'event_timestamps' &&
            col.transform_params?.sequence_group?.trim() === activeSequenceGroup),
      );
      const hasActive = groupCols.some((col) => col.column === effectiveRule.column);
      const merged = hasActive
        ? groupCols.map((col) => (col.column === effectiveRule.column ? effectiveRule : col))
        : [...groupCols, effectiveRule];
      merged.sort(
        (a, b) =>
          (a.transform_params?.sequence_order ?? Number.MAX_SAFE_INTEGER) -
            (b.transform_params?.sequence_order ?? Number.MAX_SAFE_INTEGER) ||
          a.column.localeCompare(b.column),
      );
      return merged.length > 1 ? merged : undefined;
    }
    return undefined;
  }, [activeLinkGroup, activeSequenceGroup, isOverrideMode, effectiveRule, tableRule.columns]);

  const effectivePreviewColumnRule: PolicyColumnRule = useMemo(() => {
    const base = isOverrideMode ? columnRule : effectiveRule;
    if (base.action === 'regex_mask' && !base.transform_params?.regex_rules?.length) {
      return {
        ...base,
        transform_params: {
          ...base.transform_params,
          regex_rules: defaultRegexRules({
            environment,
            classification: base.classification,
          }),
          replace_all: base.transform_params?.replace_all ?? true,
          on_no_match: base.transform_params?.on_no_match ?? 'null',
        },
      };
    }
    return base;
  }, [isOverrideMode, columnRule, effectiveRule, environment]);

  const previewTableRule: PolicyTableRule = useMemo(() => {
    if (!conditionalOverride) {
      if (effectivePreviewColumnRule === effectiveRule) return tableRule;
      return {
        ...tableRule,
        columns: tableRule.columns.map((c) =>
          c.column === effectivePreviewColumnRule.column ? effectivePreviewColumnRule : c,
        ),
      };
    }
    const rows = (tableRule.rows ?? []).map((rr, idx) => {
      if (idx !== conditionalOverride.rowRuleIndex) return rr;
      return {
        ...rr,
        when: draftPredicate,
        column_overrides: {
          ...(rr.column_overrides ?? {}),
          [columnRule.column]: compactRowOverride(draftOverride),
        },
      };
    });
    return { ...tableRule, rows };
  }, [
    conditionalOverride,
    tableRule,
    draftPredicate,
    columnRule.column,
    draftOverride,
    effectivePreviewColumnRule,
    effectiveRule,
  ]);

  const isTemplateAction = effectiveRule.action === 'template';
  const isTemplateOverride = isOverrideMode && isTemplateAction;
  const isAlgebraicAction = effectiveRule.action === 'algebraic';
  const isCrossTableSumAction = !isOverrideMode && effectiveRule.action === 'cross_table_sum';
  const isNumericAction = isAlgebraicAction || isCrossTableSumAction;
  const numericMode: NumericRuleMode = isCrossTableSumAction ? 'cross_table_sum' : 'algebraic';
  const isNumericOverride = isOverrideMode && isNumericAction;

  const templateExpr = effectiveRule.transform_params?.template ?? '';
  const templatePreserveNulls = effectiveRule.transform_params?.preserve_nulls !== false;
  const templateOnNullRef: NullReferenceBehavior =
    effectiveRule.transform_params?.on_null_reference ?? 'empty';

  const templateValidation = useMemo(
    () =>
      isTemplateAction
        ? validateTemplateExpression(templateExpr, {
            targetColumn: effectiveRule.column,
            tableColumns: tableRule.columns,
            environment,
            catalogClassifications,
            tableRows: tableRule.rows,
            currentRowRuleIndex: conditionalOverride?.rowRuleIndex ?? null,
          })
        : null,
    [
      isTemplateAction,
      templateExpr,
      effectiveRule.column,
      tableRule.columns,
      tableRule.rows,
      environment,
      catalogClassifications,
      conditionalOverride?.rowRuleIndex,
    ],
  );
  const hasInvalidTemplate = isTemplateAction && !(templateValidation?.valid ?? false);

  const parentTableKey = formatNumericTableKey(tableRule.schema_name, tableRule.table_name);
  const numericAllTables = useMemo(() => allTables ?? [tableRule], [allTables, tableRule]);
  const numericJoinOptions = useMemo(
    () =>
      discoverParentJoinOptions({
        parentTableKey,
        parentTableName: tableRule.table_name,
        allTables: numericAllTables,
        catalogTables,
        virtualForeignKeys,
      }),
    [parentTableKey, tableRule.table_name, numericAllTables, catalogTables, virtualForeignKeys],
  );
  const defaultNumericJoin = numericJoinOptions[0] ?? null;

  const numericChildTable =
    effectiveRule.transform_params?.child_table ?? defaultNumericJoin?.childTable ?? '';
  const numericChildKeyColumns = useMemo(
    () =>
      effectiveRule.transform_params?.child_key_columns ??
      defaultNumericJoin?.childKeyColumns ??
      EMPTY_STRING_LIST,
    [effectiveRule.transform_params?.child_key_columns, defaultNumericJoin?.childKeyColumns],
  );
  const numericParentKeyColumns = useMemo(
    () =>
      effectiveRule.transform_params?.parent_key_columns ??
      defaultNumericJoin?.parentKeyColumns ??
      EMPTY_STRING_LIST,
    [effectiveRule.transform_params?.parent_key_columns, defaultNumericJoin?.parentKeyColumns],
  );
  const numericForeignKeyName =
    effectiveRule.transform_params?.foreign_key_name ?? defaultNumericJoin?.foreignKeyName ?? '';
  const numericChildColumns = useMemo(
    () =>
      getChildNumericColumns({
        childTable: numericChildTable,
        childKeyColumns: numericChildKeyColumns,
        allTables: numericAllTables,
        catalogTables,
      }),
    [numericChildTable, numericChildKeyColumns, numericAllTables, catalogTables],
  );
  const effectiveNumericChildColumn = useMemo(
    () =>
      resolveEffectiveChildColumn(
        effectiveRule.transform_params?.child_column ?? '',
        numericChildColumns,
      ),
    [effectiveRule.transform_params?.child_column, numericChildColumns],
  );
  const numericParentCatalogColumns = useMemo(
    () =>
      buildParentCatalogColumnsMap({
        parentTableKey,
        catalogTables,
        catalogColumns,
      }),
    [parentTableKey, catalogTables, catalogColumns],
  );

  const numericDraftValues = useMemo<NumericRuleDraftValues>(
    () => ({
      childTable: numericChildTable,
      childColumn: effectiveNumericChildColumn,
      childKeyColumns: numericChildKeyColumns,
      parentKeyColumns: numericParentKeyColumns,
      foreignKeyName: numericForeignKeyName,
      onEmptyGroup: effectiveRule.transform_params?.on_empty_group ?? 'zero',
      expression: effectiveRule.transform_params?.expression ?? '',
      algebraicOnNull: effectiveRule.transform_params?.algebraic_on_null ?? 'propagate_null',
      onDivideByZero: effectiveRule.transform_params?.on_divide_by_zero ?? 'null',
      preserveNulls: effectiveRule.transform_params?.preserve_nulls ?? false,
    }),
    [
      numericChildTable,
      effectiveNumericChildColumn,
      numericChildKeyColumns,
      numericParentKeyColumns,
      numericForeignKeyName,
      effectiveRule.transform_params?.on_empty_group,
      effectiveRule.transform_params?.expression,
      effectiveRule.transform_params?.algebraic_on_null,
      effectiveRule.transform_params?.on_divide_by_zero,
      effectiveRule.transform_params?.preserve_nulls,
    ],
  );

  const algebraicValidation = useMemo(
    () =>
      validateAlgebraicExpression(numericDraftValues.expression, {
        targetColumn: effectiveRule.column,
        tableColumns: tableRule.columns,
        catalogColumns: numericParentCatalogColumns,
        environment,
        catalogClassifications,
      }),
    [
      numericDraftValues.expression,
      effectiveRule.column,
      tableRule.columns,
      numericParentCatalogColumns,
      environment,
      catalogClassifications,
    ],
  );

  const crossTableValidation = useMemo(
    () =>
      validateCrossTableSumConfig(
        {
          child_table: numericDraftValues.childTable,
          child_column: numericDraftValues.childColumn,
          child_key_columns: numericDraftValues.childKeyColumns,
          parent_key_columns: numericDraftValues.parentKeyColumns,
          foreign_key_name: numericDraftValues.foreignKeyName || null,
        },
        {
          parentTable: tableRule,
          targetColumn: effectiveRule.column,
          allTables: numericAllTables,
          catalogTables,
          virtualForeignKeys,
          environment,
        },
      ),
    [
      numericDraftValues.childTable,
      numericDraftValues.childColumn,
      numericDraftValues.childKeyColumns,
      numericDraftValues.parentKeyColumns,
      numericDraftValues.foreignKeyName,
      tableRule,
      effectiveRule.column,
      numericAllTables,
      catalogTables,
      virtualForeignKeys,
      environment,
    ],
  );

  const hasInvalidNumeric =
    (isAlgebraicAction && !algebraicValidation.valid) ||
    (isCrossTableSumAction && !crossTableValidation.valid);

  const {
    preview: previewResponse,
    columnResult: previewColumnResult,
    error: previewError,
    isLoading: isPreviewLoading,
  } = useColumnPreview({
    policyId,
    snapshotId,
    tableRule: previewTableRule,
    columnRule: effectivePreviewColumnRule,
    linkedColumns: linkedPreviewColumns,
    rowRuleIndex: conditionalOverride ? conditionalOverride.rowRuleIndex : null,
    // Docked mode delegates live preview queries to the adjacent TablePreviewPanel, which drives `previewStatus`.
    // Template and numeric modes render their own row-aligned preview inside their shared editor sections.
    enabled: canPreview && !docked && !isTemplateAction && !isNumericAction,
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
    (effectiveRule.classification === 'phi.direct' ||
      effectiveRule.classification === 'free_text_possible_phi');
  const maxKeepLast = isLowerEnvPhiDirect ? 4 : 8;

  const clearNumericDrafts = () => {
    setDraftResetVersion((prev) => prev + 1);
  };

  const clearInvalidLinkGroupDraft = () => {
    setInvalidLinkGroupDraft(null);
    setOverrideError(null);
    setPresetError((prev) => (prev === INVALID_LINK_GROUP_PRESET_ERROR ? null : prev));
  };

  const resolvePendingNumericParams = (): TransformParams | null => {
    return flushTopLevelDraftsRef.current ? flushTopLevelDraftsRef.current() : params;
  };

  const updateParams = (nextParams: TransformParams | null) => {
    setIsConfirmingDelete(false);
    const cleaned = sanitizeTransformParamsForAction(effectiveRule.action, nextParams);
    const nextPatch: Partial<PolicyColumnRule> = { transform_params: cleaned, preset_id: null };
    if (!actionSupportsKeyName(effectiveRule.action, cleaned) && effectiveRule.key_name) {
      nextPatch.key_name = null;
    }
    applyRulePatch(nextPatch);
  };

  const handlePresetChange = (presetId: string) => {
    setPresetError(null);
    setPresetFormMode(null);
    setIsConfirmingDelete(false);
    clearNumericDrafts();
    clearInvalidLinkGroupDraft();
    if (!presetId) {
      applyRulePatch({ preset_id: null });
      return;
    }
    const chosen = availablePresets.find((p) => p.id === presetId);
    if (!chosen) return;
    const blockReason =
      blockedPresetReasons.get(chosen.id) ??
      getPresetLowerEnvBlockReason(environment, effectiveRule.classification, chosen);
    if (blockReason) {
      setPresetError(blockReason);
      return;
    }
    const nextAction = chosen.action;
    const nextTransformParams = applyPresetTransformParams(
      nextAction,
      chosen.transform_params,
      effectiveRule.transform_params,
    );
    const nextKeyName = chosen.key_name
      ? chosen.key_name
      : actionSupportsKeyName(nextAction, nextTransformParams)
        ? (effectiveRule.key_name ?? null)
        : null;
    applyRulePatch({
      action: nextAction,
      key_name: nextKeyName,
      transform_params: nextTransformParams,
      preset_id: chosen.id,
    });
  };

  const handleActionChange = (nextAction: ColumnAction) => {
    setIsConfirmingDelete(false);
    clearNumericDrafts();
    clearInvalidLinkGroupDraft();
    const patch = applyRuleActionChange(effectiveRule, nextAction, {
      environment,
      classification: effectiveRule.classification,
    });
    if (
      nextAction === 'cross_table_sum' &&
      !patch.transform_params?.child_table &&
      defaultNumericJoin
    ) {
      const initialChildCols = getChildNumericColumns({
        childTable: defaultNumericJoin.childTable,
        childKeyColumns: defaultNumericJoin.childKeyColumns,
        allTables: numericAllTables,
        catalogTables,
      });
      patch.transform_params = {
        ...patch.transform_params,
        child_table: defaultNumericJoin.childTable,
        ...(initialChildCols[0]?.name ? { child_column: initialChildCols[0].name } : {}),
        child_key_columns: defaultNumericJoin.childKeyColumns,
        parent_key_columns: defaultNumericJoin.parentKeyColumns,
        foreign_key_name: defaultNumericJoin.foreignKeyName,
      };
    }
    applyRulePatch(patch);
  };

  const handleNumericValuesChange = (patch: Partial<NumericRuleDraftValues>) => {
    const nextValues: NumericRuleDraftValues = {
      ...numericDraftValues,
      ...patch,
    };
    updateParams(buildNumericTransformParams(numericMode, nextValues));
  };

  const handleNumericSelectChildTable = (nextChildTable: string) => {
    const matchingJoin = numericJoinOptions.find((o) => o.childTable === nextChildTable);
    const nextChildKeyCols = matchingJoin?.childKeyColumns ?? numericDraftValues.childKeyColumns;
    const nextParentKeyCols = matchingJoin?.parentKeyColumns ?? numericDraftValues.parentKeyColumns;
    const nextFkName = matchingJoin?.foreignKeyName ?? numericDraftValues.foreignKeyName;
    const nextChildCols = getChildNumericColumns({
      childTable: nextChildTable,
      childKeyColumns: nextChildKeyCols,
      allTables: numericAllTables,
      catalogTables,
    });
    handleNumericValuesChange({
      childTable: nextChildTable,
      childColumn: nextChildCols[0]?.name ?? '',
      childKeyColumns: nextChildKeyCols,
      parentKeyColumns: nextParentKeyCols,
      foreignKeyName: nextFkName,
    });
  };

  const handleNumericSelectJoin = (joinId: string) => {
    const selected = numericJoinOptions.find((o) => o.id === joinId);
    if (!selected) return;
    const nextChildCols = getChildNumericColumns({
      childTable: selected.childTable,
      childKeyColumns: selected.childKeyColumns,
      allTables: numericAllTables,
      catalogTables,
    });
    handleNumericValuesChange({
      childTable: selected.childTable,
      childColumn: resolveEffectiveChildColumn(numericDraftValues.childColumn, nextChildCols),
      childKeyColumns: selected.childKeyColumns,
      parentKeyColumns: selected.parentKeyColumns,
      foreignKeyName: selected.foreignKeyName,
    });
  };

  const findAndReplaceValidationError = getFindAndReplaceValidationError(
    effectiveRule.action,
    params,
  );
  const hasInvalidFindAndReplace = findAndReplaceValidationError !== null;

  const isApplyOverrideDisabled =
    !draftPredicate.trim() ||
    hasActiveLinkGroupError ||
    hasInvalidTemplate ||
    hasInvalidNumeric ||
    hasInvalidFindAndReplace ||
    (!isTemplateAction &&
      !isNumericAction &&
      canPreview &&
      (Boolean(previewError) || isPreviewLoading));

  const handleApplyOverride = () => {
    if (!conditionalOverride || !editable) return;
    const trimmedPredicate = draftPredicate.trim();
    if (!trimmedPredicate) {
      setPredicateError('Enter a row predicate expression.');
      setOverrideError(null);
      focusFieldById(predicateInputId);
      return;
    }
    if (hasActiveLinkGroupError) {
      setPredicateError(null);
      setOverrideError(INVALID_LINK_GROUP_OVERRIDE_ERROR);
      focusFieldById(linkGroupInputId);
      return;
    }
    if (hasInvalidTemplate || hasInvalidNumeric) {
      return;
    }
    if (hasInvalidFindAndReplace) {
      setPredicateError(null);
      setOverrideError(findAndReplaceValidationError);
      return;
    }
    if (
      !isTemplateAction &&
      !isNumericAction &&
      canPreview &&
      (Boolean(previewError) || isPreviewLoading)
    ) {
      return;
    }
    setPredicateError(null);
    setOverrideError(null);
    setIsConfirmingDiscard(false);
    const resolvedParams = resolvePendingNumericParams();
    clearNumericDrafts();
    const cleanedParams = sanitizeTransformParamsForAction(effectiveRule.action, resolvedParams);
    const normalizedParams =
      effectiveRule.action === 'algebraic' && typeof cleanedParams?.expression === 'string'
        ? { ...cleanedParams, expression: cleanedParams.expression.trim() }
        : cleanedParams;
    const finalSpec: RowColumnOverrideSpec = {
      action: effectiveRule.action,
      ...(actionSupportsKeyName(effectiveRule.action, normalizedParams) &&
      effectiveRule.key_name?.trim()
        ? { key_name: effectiveRule.key_name.trim() }
        : {}),
      ...(normalizedParams ? { transform_params: normalizedParams } : {}),
      ...(effectiveRule.preset_id ? { preset_id: effectiveRule.preset_id } : {}),
    };
    conditionalOverride.onApply(trimmedPredicate, finalSpec);
    if (docked) {
      armDockedFocusRestore();
    }
    onClose();
  };

  const openSavePresetForm = () => {
    setIsConfirmingDelete(false);
    setPresetName('');
    setPresetDescription('');
    setPresetNameError(null);
    setPresetError(null);
    if (presetFormMode === 'create') {
      focusFieldById(presetNameInputId);
    }
    setPresetFormMode('create');
  };

  const openEditPresetForm = () => {
    if (!activePreset || activePreset.built_in) return;
    setIsConfirmingDelete(false);
    setPresetName(activePreset.name);
    setPresetDescription(activePreset.description);
    setPresetNameError(null);
    setPresetError(null);
    if (presetFormMode === 'edit') {
      focusFieldById(presetNameInputId);
    }
    setPresetFormMode('edit');
  };

  const handlePresetFormSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (createPreset.isPending || updatePreset.isPending) return;
    if (hasActiveLinkGroupError) {
      setPresetNameError(null);
      setPresetError(INVALID_LINK_GROUP_PRESET_ERROR);
      return;
    }
    if (hasInvalidTemplate || hasInvalidNumeric) {
      return;
    }
    if (hasInvalidFindAndReplace) {
      setPresetNameError(null);
      setPresetError(findAndReplaceValidationError);
      return;
    }
    const resolvedParams = resolvePendingNumericParams();
    clearNumericDrafts();
    const cleanedParams = sanitizeTransformParamsForAction(effectiveRule.action, resolvedParams);
    if (resolvedParams !== params) {
      applyRulePatch({ transform_params: cleanedParams });
    }
    const trimmedName = presetName.trim();
    if (!trimmedName) {
      setPresetNameError('Enter a preset name.');
      setPresetError(null);
      focusFieldById(presetNameInputId);
      return;
    }
    setPresetNameError(null);
    setPresetError(null);
    const presetParams = stripConsistentWithFromParams(cleanedParams);
    const keyName = actionSupportsKeyName(effectiveRule.action, presetParams)
      ? effectiveRule.key_name?.trim() || null
      : null;

    try {
      if (presetFormMode === 'edit' && activePreset && !activePreset.built_in) {
        const updated = await updatePreset.mutateAsync({
          id: activePreset.id,
          body: {
            name: trimmedName,
            description: presetDescription.trim(),
            action: effectiveRule.action,
            key_name: keyName,
            transform_params: presetParams,
          },
        });
        applyRulePatch({ preset_id: updated.id });
      } else {
        const created = await createPreset.mutateAsync({
          name: trimmedName,
          description: presetDescription.trim(),
          action: effectiveRule.action,
          key_name: keyName,
          transform_params: presetParams,
        });
        applyRulePatch({ preset_id: created.id });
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
      applyRulePatch({ preset_id: null });
      setPresetFormMode(null);
      setPresetNameError(null);
      setIsConfirmingDelete(false);
    } catch (err: unknown) {
      setPresetError(errorMessage(err));
      throw err;
    }
  };

  const isSemiStructured =
    effectiveRule.action === 'json_mask' ||
    effectiveRule.action === 'xml_mask' ||
    effectiveRule.action === 'html_mask';
  const isCsvMask = effectiveRule.action === 'csv_mask';
  const isRegexMask = effectiveRule.action === 'regex_mask';
  const activeConsistentWith = actionSupportsConsistentWith(effectiveRule.action, params)
    ? getConsistentWithFromParams(params)
    : null;
  const isLowerEnvSensitive =
    environment === 'lower-env' &&
    (effectiveRule.classification === 'phi.direct' ||
      effectiveRule.classification === 'free_text_possible_phi' ||
      effectiveRule.classification === 'secret');
  const isLowerEnvSecret = environment === 'lower-env' && effectiveRule.classification === 'secret';

  const columnClassification = effectiveRule.classification;
  const columnContext = useMemo(
    () => ({
      environment,
      classification: columnClassification,
    }),
    [environment, columnClassification],
  );
  const allowedLowerEnvLeafActionSet = useMemo(
    () => new Set(allowedLowerEnvLeafActions(columnContext)),
    [columnContext],
  );

  const pathRulesParam = params?.path_rules;
  const currentPathRules: PathRuleParam[] = useMemo(
    () =>
      isSemiStructured && pathRulesParam && pathRulesParam.length > 0
        ? pathRulesParam
        : isSemiStructured
          ? defaultPathRulesForAction(
              effectiveRule.action as 'json_mask' | 'xml_mask' | 'html_mask',
              columnContext,
            )
          : [],
    [isSemiStructured, pathRulesParam, effectiveRule.action, columnContext],
  );
  const [initialPathRulesState] = useState<{
    key: string;
    rules: PathRuleParam[];
  }>(() => ({
    key: columnIdentityKey,
    rules: isSemiStructured ? currentPathRules.map((r) => ({ ...r })) : [],
  }));
  const pendingPathDiffs = useMemo(() => {
    if (!isSemiStructured) return [];
    const baselineRules =
      initialPathRulesState.key === columnIdentityKey
        ? initialPathRulesState.rules
        : currentPathRules;
    return diffPathRules(baselineRules, currentPathRules);
  }, [isSemiStructured, initialPathRulesState, columnIdentityKey, currentPathRules]);
  const currentParseErrorFallback: ParseErrorFallback = params?.on_parse_error ?? 'null';

  const { armRemovalFocus: armPathRuleRemovalFocus, getItemRef: getPathRuleDeleteBtnRef } =
    useListRemovalFocus({
      itemCount: currentPathRules.length,
      fallbackRef: addPathRuleButtonRef,
      fallbackRefs: [closeButtonRef],
      fallbackToMainContent: false,
    });
  const pathRuleReorderFocus = useListReorderFocus({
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
      effectiveRule.action === 'json_mask'
        ? '$.patient.name'
        : effectiveRule.action === 'html_mask'
          ? '//span/@data-mrn'
          : '/record/patient/name';
    updateSemiStructuredParams([
      ...currentPathRules,
      defaultPathRuleForAction(
        effectiveRule.action as 'json_mask' | 'xml_mask' | 'html_mask',
        defaultPath,
        columnContext,
      ),
    ]);
  };

  const handleUpdatePathRule = (index: number, patch: Partial<PathRuleParam>) => {
    const next = currentPathRules.map((rule, i) => {
      if (i !== index) return rule;
      const merged: PathRuleParam = { ...rule, ...patch };
      if (patch.action && patch.action !== rule.action) {
        const seededSub = seedTransformParamsForAction(
          patch.action,
          merged.transform_params,
          columnContext,
        );
        merged.transform_params = seededSub ?? undefined;
      }
      if (!actionSupportsKeyName(merged.action, merged.transform_params)) {
        delete merged.key_name;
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

  const csvIndexRulesParam = params?.index_rules;
  const csvDefaultRuleParam = params?.default_rule ?? null;
  const currentCsvDelimiter = params?.delimiter ?? ',';
  const currentCsvQuoteChar =
    params?.quote_char === undefined || params?.quote_char === null ? '"' : params.quote_char;
  const currentCsvPreserveQuotes = params?.preserve_quotes ?? true;
  const csvScopeKey = `${columnIdentityKey}:${isOverrideMode ? 'override' : 'column'}`;
  const [customCsvDelimiterScope, setCustomCsvDelimiterScope] = useState<string | null>(null);
  const [customCsvQuoteScope, setCustomCsvQuoteScope] = useState<string | null>(null);
  const isCustomCsvDelimiter =
    customCsvDelimiterScope === csvScopeKey ||
    !CSV_DELIMITER_PRESET_VALUES.has(currentCsvDelimiter);
  const isCustomCsvQuote =
    customCsvQuoteScope === csvScopeKey || !CSV_QUOTE_PRESET_VALUES.has(currentCsvQuoteChar);
  const csvDelimiterSelectValue = isCustomCsvDelimiter ? CSV_CUSTOM_SENTINEL : currentCsvDelimiter;
  const csvQuoteSelectValue = isCustomCsvQuote ? CSV_CUSTOM_SENTINEL : currentCsvQuoteChar;
  const csvDelimiterError = getCsvDelimiterValidationError(currentCsvDelimiter);
  const csvQuoteError = getCsvQuoteValidationError(currentCsvQuoteChar, currentCsvDelimiter);
  const isCsvQuotingDisabled = currentCsvQuoteChar === '';
  const currentCsvIndexRules: CsvIndexRuleParam[] = useMemo(
    () =>
      isCsvMask && csvIndexRulesParam && csvIndexRulesParam.length > 0
        ? csvIndexRulesParam
        : isCsvMask && !csvDefaultRuleParam
          ? defaultCsvIndexRules(columnContext)
          : (csvIndexRulesParam ?? []),
    [isCsvMask, csvIndexRulesParam, csvDefaultRuleParam, columnContext],
  );
  const currentCsvDefaultRule: CsvDefaultRuleParam | null = isCsvMask ? csvDefaultRuleParam : null;

  const { armRemovalFocus: armCsvRuleRemovalFocus, getItemRef: getCsvRuleDeleteBtnRef } =
    useListRemovalFocus({
      itemCount: currentCsvIndexRules.length,
      fallbackRef: addCsvRuleButtonRef,
      fallbackRefs: [closeButtonRef],
      fallbackToMainContent: false,
    });
  const csvRuleReorderFocus = useListReorderFocus({
    fallbackRef: addCsvRuleButtonRef,
    fallbackRefs: [closeButtonRef],
    fallbackToMainContent: false,
  });

  const updateCsvMaskParams = (patch: Partial<TransformParams>) => {
    const nextDelimiter = patch.delimiter !== undefined ? patch.delimiter : currentCsvDelimiter;
    const nextQuoteChar = patch.quote_char !== undefined ? patch.quote_char : currentCsvQuoteChar;
    const nextPreserveQuotes =
      patch.preserve_quotes !== undefined ? patch.preserve_quotes : currentCsvPreserveQuotes;
    const nextIndexRules =
      patch.index_rules !== undefined ? patch.index_rules : currentCsvIndexRules;
    const nextDefaultRule =
      patch.default_rule !== undefined ? patch.default_rule : currentCsvDefaultRule;
    const nextFallback =
      patch.on_parse_error !== undefined ? patch.on_parse_error : currentParseErrorFallback;
    const next: TransformParams = {
      delimiter: nextDelimiter,
      quote_char: nextQuoteChar,
      preserve_quotes: nextPreserveQuotes,
      index_rules: nextIndexRules,
      on_parse_error: nextFallback,
    };
    if (nextDefaultRule) {
      next.default_rule = nextDefaultRule;
    }
    updateParams(next);
  };

  const handleAddCsvIndexRule = () => {
    if (!isCsvMask) return;
    const usedIndices = new Set(currentCsvIndexRules.map((r) => r.index));
    let nextIndex = 0;
    while (usedIndices.has(nextIndex) && nextIndex < 1023) {
      nextIndex += 1;
    }
    updateCsvMaskParams({
      index_rules: [...currentCsvIndexRules, defaultCsvIndexRule(nextIndex, columnContext)],
    });
  };

  const handleUpdateCsvIndexRule = (rulePos: number, patch: Partial<CsvIndexRuleParam>) => {
    const next = currentCsvIndexRules.map((rule, i) => {
      if (i !== rulePos) return rule;
      const merged: CsvIndexRuleParam = { ...rule, ...patch };
      if (patch.action && patch.action !== rule.action) {
        const seededSub = seedTransformParamsForAction(
          patch.action,
          merged.transform_params,
          columnContext,
        );
        merged.transform_params = seededSub ?? undefined;
      }
      if (!actionSupportsKeyName(merged.action, merged.transform_params)) {
        delete merged.key_name;
      }
      return merged;
    });
    updateCsvMaskParams({ index_rules: next });
  };

  const handleMoveCsvIndexRule = (rulePos: number, delta: -1 | 1) => {
    const target = rulePos + delta;
    if (target < 0 || target >= currentCsvIndexRules.length) return;
    const next = [...currentCsvIndexRules];
    const [moved] = next.splice(rulePos, 1);
    if (!moved) return;
    next.splice(target, 0, moved);
    updateCsvMaskParams({ index_rules: next });
  };

  const handleDeleteCsvIndexRule = (rulePos: number) => {
    if (currentCsvIndexRules.length <= 1 && !currentCsvDefaultRule) return;
    armCsvRuleRemovalFocus(rulePos);
    const next = currentCsvIndexRules.filter((_, i) => i !== rulePos);
    updateCsvMaskParams({ index_rules: next });
  };

  const handleUpdateCsvDefaultRule = (patch: Partial<CsvDefaultRuleParam> | null) => {
    if (patch === null) {
      updateCsvMaskParams({ default_rule: null });
      return;
    }
    const base: CsvDefaultRuleParam = currentCsvDefaultRule ?? {
      action: allowedLowerEnvLeafActions(columnContext)[0] ?? 'redact',
    };
    const merged: CsvDefaultRuleParam = { ...base, ...patch };
    if (patch.action && patch.action !== base.action) {
      const seededSub = seedTransformParamsForAction(
        patch.action,
        merged.transform_params,
        columnContext,
      );
      merged.transform_params = seededSub ?? undefined;
    }
    if (!actionSupportsKeyName(merged.action, merged.transform_params)) {
      delete merged.key_name;
    }
    updateCsvMaskParams({ default_rule: merged });
  };

  const regexColumnContext = columnContext;
  const allowedRegexGroupActionSet = useMemo(
    () => new Set(allowedRegexGroupActions(regexColumnContext)),
    [regexColumnContext],
  );

  const regexRulesParam = params?.regex_rules;
  const currentRegexRules: RegexRuleParam[] = useMemo(
    () =>
      isRegexMask && regexRulesParam && regexRulesParam.length > 0
        ? regexRulesParam
        : isRegexMask
          ? defaultRegexRules(regexColumnContext)
          : [],
    [isRegexMask, regexRulesParam, regexColumnContext],
  );
  const currentReplaceAll = params?.replace_all !== false;
  const currentNoMatchFallback: NoMatchFallback = params?.on_no_match ?? 'null';

  const { armRemovalFocus: armRegexRuleRemovalFocus, getItemRef: getRegexRuleDeleteBtnRef } =
    useListRemovalFocus({
      itemCount: currentRegexRules.length,
      fallbackRef: addRegexRuleButtonRef,
      fallbackRefs: [closeButtonRef],
      fallbackToMainContent: false,
    });
  const regexRuleReorderFocus = useListReorderFocus({
    fallbackRef: addRegexRuleButtonRef,
    fallbackRefs: [closeButtonRef],
    fallbackToMainContent: false,
  });

  const updateRegexMaskParams = (
    nextRules: RegexRuleParam[],
    nextReplaceAll: boolean = currentReplaceAll,
    nextFallback: NoMatchFallback = currentNoMatchFallback,
  ) => {
    updateParams({
      regex_rules: nextRules,
      replace_all: nextReplaceAll,
      on_no_match: nextFallback,
    });
  };

  const handleAddRegexRule = () => {
    if (!isRegexMask) return;
    updateRegexMaskParams([
      ...currentRegexRules,
      {
        pattern: '([0-9]+)',
        groups: [defaultRegexCaptureGroup(regexColumnContext)],
      },
    ]);
  };

  const handleUpdateRegexPattern = (index: number, nextPattern: string) => {
    const inspection = inspectRegexPattern(nextPattern);
    const next = currentRegexRules.map((rule, i) => {
      if (i !== index) return rule;
      let nextGroups = rule.groups;
      if (inspection.valid && inspection.captureGroupCount !== rule.groups.length) {
        nextGroups = Array.from({ length: inspection.captureGroupCount }, (_, gIdx) => {
          const existing = rule.groups[gIdx];
          if (existing) return existing;
          return defaultRegexCaptureGroup(regexColumnContext);
        });
      }
      return {
        ...rule,
        pattern: nextPattern,
        groups: nextGroups,
      };
    });
    updateRegexMaskParams(next);
  };

  const handleUpdateRegexGroup = (
    ruleIndex: number,
    groupIndex: number,
    patch: Partial<RegexCaptureGroupParam>,
  ) => {
    const next = currentRegexRules.map((rule, rIdx) => {
      if (rIdx !== ruleIndex) return rule;
      const nextGroups = rule.groups.map((grp, gIdx) => {
        if (gIdx !== groupIndex) return grp;
        const merged: RegexCaptureGroupParam = { ...grp, ...patch };
        if (patch.action && patch.action !== grp.action) {
          const seeded = seedTransformParamsForAction(
            patch.action,
            merged.transform_params,
            regexColumnContext,
          );
          merged.transform_params = seeded ?? undefined;
        }
        if (!actionSupportsKeyName(merged.action, merged.transform_params)) {
          delete merged.key_name;
        }
        return merged;
      });
      return { ...rule, groups: nextGroups };
    });
    updateRegexMaskParams(next);
  };

  const handleMoveRegexRule = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= currentRegexRules.length) return;
    const next = [...currentRegexRules];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(target, 0, moved);
    updateRegexMaskParams(next);
  };

  const handleDeleteRegexRule = (index: number) => {
    if (currentRegexRules.length <= 1) return;
    armRegexRuleRemovalFocus(index);
    const next = currentRegexRules.filter((_, i) => i !== index);
    updateRegexMaskParams(next);
  };

  const totalRegexSamples = previewColumnResult?.samples.length ?? 0;
  const clampedRegexSampleIndex =
    totalRegexSamples > 0 ? Math.min(regexSampleIndex, totalRegexSamples - 1) : 0;

  useEffect(() => {
    const target = pendingRegexPagerFocusRef.current;
    if (!target) return;
    pendingRegexPagerFocusRef.current = null;
    if (target === 'next' && clampedRegexSampleIndex < totalRegexSamples - 1) {
      nextRegexSampleBtnRef.current?.focus();
    } else if (target === 'prev' && clampedRegexSampleIndex > 0) {
      prevRegexSampleBtnRef.current?.focus();
    }
  }, [clampedRegexSampleIndex, totalRegexSamples]);

  const drawerHeader = (
    <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
      <div className="min-w-0">
        {isOverrideMode ? (
          <>
            <Heading level="drawer" id={titleId} data-testid="transform-preset-drawer-title">
              Configure Conditional Override
            </Heading>
            <p
              data-testid="transform-preset-override-subtitle"
              className="mt-1 truncate font-mono text-xs text-slate-600"
              title={`${tableRule.schema_name}.${tableRule.table_name} · ${columnRule.column} · when ${draftPredicate.trim() || '?'}`}
            >
              {tableRule.schema_name}.{tableRule.table_name} · {columnRule.column} · when{' '}
              {draftPredicate.trim() || '?'}
            </p>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <span data-testid="transform-preset-column-name" className="sr-only">
                {columnRule.column}
              </span>
              <ClassificationBadge label={columnRule.classification ?? null} />
            </div>
          </>
        ) : (
          <>
            <p
              id={titleId}
              className="text-[11px] font-semibold uppercase tracking-wider text-slate-500"
            >
              {docked ? 'Column Rule' : 'Transform & Preset'}
            </p>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <Heading
                level="card"
                data-testid="transform-preset-column-name"
                className="truncate font-mono"
                title={`${tableRule.schema_name}.${tableRule.table_name}.${columnRule.column}`}
              >
                {columnRule.column}
              </Heading>
              <ClassificationBadge label={columnRule.classification ?? null} />
            </div>
          </>
        )}
      </div>
      <button
        ref={closeButtonRef}
        type="button"
        aria-label={
          isOverrideMode
            ? 'Close conditional override panel'
            : docked
              ? `Close column rule panel for ${columnRule.column}`
              : 'Close transform and preset panel'
        }
        onClick={handleRequestClose}
        className="rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );

  const renderWrapper = (footerContent: ReactNode, content: ReactNode) => {
    if (docked) {
      return (
        <aside
          ref={dockedAsideRef}
          data-testid="transform-preset-drawer"
          aria-labelledby={titleId}
          className="flex w-full shrink-0 flex-col self-start rounded-xl border border-slate-200 bg-white shadow-xs lg:w-[340px] lg:max-h-[calc(100vh-12rem)]"
        >
          {drawerHeader}
          <ScrollableRegion
            axis="y"
            ariaLabel={`Column rule configuration for ${columnRule.column}`}
            className="flex-1 space-y-4 px-5 py-4"
          >
            {content}
          </ScrollableRegion>
          <div className="flex items-center justify-between gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3 text-xs text-slate-600 rounded-b-xl">
            <span
              data-testid="drawer-preview-status"
              role="status"
              aria-live="polite"
              className={`inline-flex items-center gap-1.5 font-medium ${
                previewStatus === 'error'
                  ? 'text-amber-900'
                  : previewStatus === 'updating'
                    ? 'text-indigo-700'
                    : 'text-emerald-700'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  previewStatus === 'error'
                    ? 'bg-amber-600'
                    : previewStatus === 'updating'
                      ? 'bg-indigo-500 animate-pulse'
                      : 'bg-emerald-500'
                }`}
                aria-hidden="true"
              />
              {previewStatus === 'error'
                ? 'Preview paused on error'
                : previewStatus === 'updating'
                  ? 'Updating preview'
                  : 'Preview updates live'}
            </span>
            <span className="font-mono text-[11px] text-slate-600">{effectiveRule.action}</span>
          </div>
        </aside>
      );
    }

    return (
      <SlideOverDrawer
        open
        onClose={onClose}
        labelledBy={titleId}
        initialFocusRef={closeButtonRef}
        returnFocusRef={returnFocusRef}
        preventClose={Boolean(presetFormMode) || effectiveConfirmingDelete || isOverrideDirty}
        onPreventedClose={
          !presetFormMode &&
          !effectiveConfirmingDelete &&
          !effectiveConfirmingDiscard &&
          isOverrideDirty
            ? handleRequestClose
            : undefined
        }
        dialogTestId="transform-preset-drawer"
        widthClassName={
          isTemplateOverride || isNumericOverride
            ? 'max-w-[560px]'
            : isSemiStructured || isRegexMask || isOverrideMode
              ? 'max-w-[460px]'
              : 'max-w-[360px]'
        }
        header={drawerHeader}
        bodyClassName="space-y-4 px-5 py-4"
        footer={footerContent}
      >
        {content}
      </SlideOverDrawer>
    );
  };

  return renderWrapper(
    (canPreview && !isTemplateAction && !isNumericAction) || isOverrideMode ? (
      <div className="border-t border-slate-200 bg-slate-50">
        {canPreview && !isTemplateAction && !isNumericAction && (
          <div data-testid="transform-preset-live-preview" className="px-5 py-4">
            <div className="rounded-lg border border-slate-200 bg-white p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                {isSemiStructured ? (
                  <button
                    type="button"
                    aria-expanded={payloadPreviewOpen}
                    aria-controls={
                      payloadPreviewOpen && Boolean(previewColumnResult) && !previewError
                        ? payloadPreviewPanelId
                        : undefined
                    }
                    onClick={() => setPayloadPreviewOpen((prev) => !prev)}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-slate-600 hover:text-slate-900"
                  >
                    {payloadPreviewOpen ? (
                      <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    {isOverrideMode ? 'Live Conditional Preview' : 'Live payload preview'}
                  </button>
                ) : (
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-600">
                    {isOverrideMode ? 'Live Conditional Preview' : 'Live preview'}
                  </span>
                )}
                <div className="flex items-center gap-1.5">
                  <span data-testid="transform-preset-preview-status" className="sr-only">
                    {previewStatusMessage}
                  </span>
                  {isRegexMask && totalRegexSamples > 0 && !previewError && (
                    <div
                      className="flex items-center gap-1 text-[11px] text-slate-600"
                      data-testid="regex-preview-pager"
                    >
                      <button
                        ref={prevRegexSampleBtnRef}
                        type="button"
                        aria-label="Previous sample"
                        disabled={clampedRegexSampleIndex <= 0}
                        onClick={() => {
                          const nextIndex = Math.max(0, clampedRegexSampleIndex - 1);
                          if (nextIndex === 0 && totalRegexSamples > 1) {
                            pendingRegexPagerFocusRef.current = 'next';
                          }
                          setRegexSampleIndex(nextIndex);
                          announce(`Showing sample ${nextIndex + 1} of ${totalRegexSamples}`);
                        }}
                        className="rounded p-0.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:opacity-35"
                      >
                        <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                      <span className="tabular-nums">
                        Sample {clampedRegexSampleIndex + 1} of {totalRegexSamples}
                      </span>
                      <button
                        ref={nextRegexSampleBtnRef}
                        type="button"
                        aria-label="Next sample"
                        disabled={clampedRegexSampleIndex >= totalRegexSamples - 1}
                        onClick={() => {
                          const nextIndex = Math.min(
                            totalRegexSamples - 1,
                            clampedRegexSampleIndex + 1,
                          );
                          if (nextIndex === totalRegexSamples - 1 && totalRegexSamples > 1) {
                            pendingRegexPagerFocusRef.current = 'prev';
                          }
                          setRegexSampleIndex(nextIndex);
                          announce(`Showing sample ${nextIndex + 1} of ${totalRegexSamples}`);
                        }}
                        className="rounded p-0.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:opacity-35"
                      >
                        <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  )}
                  {isOverrideMode ? (
                    isPreviewLoading ? (
                      <span
                        data-testid="compiler-check-loading-badge"
                        className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-700"
                      >
                        <span
                          className="h-1.5 w-1.5 rounded-full bg-amber-400 animate-pulse"
                          aria-hidden="true"
                        />
                        Checking…
                      </span>
                    ) : previewError ? (
                      <span
                        data-testid="compiler-check-failed-badge"
                        className="inline-flex items-center gap-1 rounded-full border border-rose-200 bg-rose-50 px-2 py-0.5 text-[10px] font-semibold text-rose-800"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-rose-600" aria-hidden="true" />
                        Compiler check failed
                      </span>
                    ) : previewColumnResult && previewColumnResult.warnings.length > 0 ? (
                      <span
                        data-testid="compiler-check-warning-badge"
                        className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-900"
                      >
                        <span
                          className="h-1.5 w-1.5 rounded-full bg-amber-600"
                          aria-hidden="true"
                        />
                        Passed with {previewColumnResult.warnings.length}{' '}
                        {previewColumnResult.warnings.length === 1 ? 'warning' : 'warnings'}
                      </span>
                    ) : previewColumnResult ? (
                      <span
                        data-testid="compiler-check-passed-badge"
                        className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-800"
                      >
                        <span
                          className="h-1.5 w-1.5 rounded-full bg-emerald-600"
                          aria-hidden="true"
                        />
                        Compiler check passed
                      </span>
                    ) : (
                      <span
                        className="h-2 w-2 rounded-full bg-amber-400 animate-pulse"
                        aria-hidden="true"
                      />
                    )
                  ) : (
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
                  )}
                </div>
              </div>

              {previewError ? (
                <p role="alert" className="text-xs text-rose-700">
                  {errorMessage(previewError)}
                </p>
              ) : previewColumnResult ? (
                isSemiStructured ? (
                  payloadPreviewOpen && (
                    <div
                      id={payloadPreviewPanelId}
                      className="space-y-2.5"
                      data-testid="semi-structured-payload-preview"
                    >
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
                                {formatPreviewPayload(pair.input, effectiveRule.action)}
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
                                  : formatPreviewPayload(pair.output, effectiveRule.action)}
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
                            <TriangleExclamationPoint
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
                ) : isRegexMask ? (
                  (() => {
                    const pair = previewColumnResult.samples[clampedRegexSampleIndex];
                    if (!pair) return null;
                    const beforeSegments = buildRegexBeforeSegments(
                      pair.input,
                      currentRegexRules,
                      currentReplaceAll,
                    );
                    const afterText = previewColumnResult.dropped
                      ? 'dropped'
                      : pair.output === null
                        ? 'NULL'
                        : pair.output;
                    const afterSegments =
                      pair.output !== null && !previewColumnResult.dropped
                        ? buildRegexAfterSegments(pair.output, beforeSegments)
                        : [{ text: afterText, groupIndex: null }];
                    return (
                      <div className="space-y-2" data-testid="regex-mask-live-preview">
                        <div className="rounded-md border border-slate-200 bg-slate-50/70 px-3 py-2 space-y-1.5 font-mono text-xs">
                          <div className="flex items-baseline gap-3">
                            <span className="w-11 shrink-0 font-sans text-[11px] font-medium text-slate-500">
                              Before
                            </span>
                            <span
                              className="min-w-0 break-all text-slate-800"
                              data-testid="regex-preview-before"
                            >
                              {beforeSegments.map((seg, sIdx) =>
                                seg.groupIndex !== null ? (
                                  <span
                                    key={sIdx}
                                    className="rounded bg-sky-100 px-1 py-0.5 font-medium text-sky-900"
                                  >
                                    {seg.text}
                                  </span>
                                ) : (
                                  <Fragment key={sIdx}>{seg.text}</Fragment>
                                ),
                              )}
                            </span>
                          </div>
                          <div className="flex items-baseline gap-3">
                            <span className="w-11 shrink-0 font-sans text-[11px] font-medium text-slate-500">
                              After
                            </span>
                            <span
                              className="min-w-0 break-all text-slate-800"
                              data-testid="regex-preview-after"
                            >
                              {pair.output === null ? (
                                <span className="font-semibold text-slate-500">NULL</span>
                              ) : (
                                afterSegments.map((seg, sIdx) =>
                                  seg.groupIndex !== null ? (
                                    <span
                                      key={sIdx}
                                      className="rounded bg-emerald-100 px-1 py-0.5 font-semibold text-emerald-900"
                                    >
                                      {seg.text}
                                    </span>
                                  ) : (
                                    <Fragment key={sIdx}>{seg.text}</Fragment>
                                  ),
                                )
                              )}
                            </span>
                          </div>
                        </div>
                        {previewColumnResult.warnings.length > 0 && (
                          <section
                            aria-label="Policy validation warnings"
                            data-testid="transform-preset-preview-warnings"
                            className="mt-2 space-y-1.5 rounded-md border border-amber-300 bg-amber-50 p-2.5 text-[11px] text-amber-900"
                          >
                            <div className="flex items-center gap-1.5 font-semibold text-amber-900">
                              <TriangleExclamationPoint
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
                    );
                  })()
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
                          <TriangleExclamationPoint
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
                                  const isCurrent = colResult.column === effectiveRule.column;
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
                                      const isCurrent = colResult.column === effectiveRule.column;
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
                    {activeSequenceGroup &&
                      previewResponse &&
                      previewResponse.columns.length > 1 &&
                      (() => {
                        const orderByCol = new Map<string, number>();
                        for (const col of linkedPreviewColumns ?? []) {
                          if (col.transform_params?.sequence_order != null) {
                            orderByCol.set(col.column, col.transform_params.sequence_order);
                          }
                        }
                        const orderedResults = [...previewResponse.columns].sort(
                          (a, b) =>
                            (orderByCol.get(a.column) ?? Number.MAX_SAFE_INTEGER) -
                              (orderByCol.get(b.column) ?? Number.MAX_SAFE_INTEGER) ||
                            a.column.localeCompare(b.column),
                        );
                        let orderVerified = true;
                        let prevOut: string | null = null;
                        for (const colRes of orderedResults) {
                          const out = colRes.samples[0]?.output ?? null;
                          if (out !== null) {
                            if (prevOut !== null && out < prevOut) {
                              orderVerified = false;
                            }
                            prevOut = out;
                          }
                        }
                        return (
                          <div
                            data-testid="transform-preset-sequence-preview"
                            className="mt-3 border-t border-slate-200 pt-2.5"
                          >
                            <div className="mb-1.5 flex items-center justify-between gap-2">
                              <span className="text-[11px] font-semibold text-slate-700">
                                Sequence preview ({activeSequenceGroup})
                              </span>
                              {orderVerified && (
                                <span
                                  data-testid="sequence-preview-order-verified"
                                  className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700"
                                >
                                  Order verified
                                </span>
                              )}
                            </div>
                            <ScrollableRegion
                              axis="x"
                              ariaLabel={`Sequence preview (${activeSequenceGroup})`}
                              className="rounded-md border border-slate-200 bg-slate-50/70"
                            >
                              <table
                                aria-label={`Sequence preview (${activeSequenceGroup})`}
                                className="w-full border-collapse text-left font-mono text-[11px]"
                              >
                                <thead>
                                  <tr className="border-b border-slate-200 bg-slate-100/70 text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                                    <th scope="col" className="px-2 py-1.5">
                                      Stage
                                    </th>
                                    <th scope="col" className="px-2 py-1.5">
                                      Original
                                    </th>
                                    <th scope="col" className="px-2 py-1.5">
                                      Synthesized
                                    </th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100">
                                  {orderedResults.map((colRes) => {
                                    const isCurrent = colRes.column === effectiveRule.column;
                                    const sample = colRes.samples[0];
                                    const stageNum = orderByCol.get(colRes.column);
                                    return (
                                      <tr
                                        key={colRes.column}
                                        className={isCurrent ? 'bg-indigo-50/70' : undefined}
                                      >
                                        <td
                                          className={`whitespace-nowrap px-2 py-1.5 ${
                                            isCurrent
                                              ? 'font-semibold text-indigo-800'
                                              : 'text-slate-700'
                                          }`}
                                        >
                                          {stageNum !== undefined ? `${stageNum}. ` : ''}
                                          {colRes.column}
                                        </td>
                                        <td className="whitespace-nowrap px-2 py-1.5 text-slate-500">
                                          {sample?.input ?? '—'}
                                        </td>
                                        <td
                                          className={`whitespace-nowrap px-2 py-1.5 ${
                                            isCurrent
                                              ? 'font-semibold text-indigo-800'
                                              : 'font-medium text-slate-800'
                                          }`}
                                        >
                                          {sample?.output ?? 'NULL'}
                                        </td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </ScrollableRegion>
                          </div>
                        );
                      })()}
                  </div>
                )
              ) : (
                <LoadingStatus as="p" className="text-xs text-slate-500">
                  Loading sample preview…
                </LoadingStatus>
              )}
            </div>
          </div>
        )}
        {isOverrideMode && (
          <div className="space-y-2.5 border-t border-slate-200 bg-white px-5 py-3">
            <FormErrorSummary error={activeOverrideError} />
            {effectiveConfirmingDiscard ? (
              <div
                role="group"
                aria-label="Discard unsaved override changes"
                data-testid="override-discard-confirm-bar"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2"
              >
                <span className="text-xs font-medium text-amber-900">
                  Discard unsaved override changes?
                </span>
                <div className="flex items-center gap-2">
                  <OutlinedButton
                    ref={keepEditingButtonRef}
                    type="button"
                    onClick={handleKeepEditing}
                    size="sm"
                  >
                    Keep editing
                  </OutlinedButton>
                  <button
                    type="button"
                    onClick={handleConfirmDiscard}
                    className="rounded-lg bg-rose-600 px-3 py-1 text-xs font-semibold text-white hover:bg-rose-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-600"
                  >
                    Discard changes
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-end gap-2.5">
                <OutlinedButton
                  ref={cancelOverrideButtonRef}
                  type="button"
                  onClick={handleRequestClose}
                >
                  Cancel
                </OutlinedButton>
                {editable && (
                  <ActionButton
                    type="button"
                    data-testid="apply-override-button"
                    disabled={isApplyOverrideDisabled}
                    onClick={handleApplyOverride}
                  >
                    Apply Override
                  </ActionButton>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    ) : undefined,
    <>
      {isTablePreserved && (
        <div
          data-testid="transform-preset-preserved-notice"
          className="flex items-start gap-2 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-950"
        >
          <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-700" aria-hidden="true" />
          <p className="leading-relaxed">
            Rules are locked while table mode is set to Preserve destination. Switch table mode back
            to De-identify to make changes.
          </p>
        </div>
      )}
      {/* Conditional predicate editor (conditional-override mode) */}
      {isOverrideMode && (
        <div className="space-y-1.5">
          <FormField
            id={predicateInputId}
            label="When condition"
            error={predicateError}
            className="space-y-1.5"
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                disabled={!editable}
                value={draftPredicate}
                onChange={(e) => {
                  setDraftPredicate(e.target.value);
                  setPredicateError(null);
                }}
                placeholder="diagnosis_code LIKE 'F%'"
                className="w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
              />
            )}
          </FormField>
          {siblingOverrideColumns.length > 0 && (
            <div
              data-testid="shared-predicate-notice"
              className="flex items-start gap-2 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-900"
            >
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-700" aria-hidden="true" />
              <p>
                Shared condition: editing this predicate also updates sibling{' '}
                {siblingOverrideColumns.length === 1 ? 'override' : 'overrides'}{' '}
                {siblingOverrideColumns.map((col, idx) => (
                  <Fragment key={col}>
                    {idx > 0 && (idx === siblingOverrideColumns.length - 1 ? ' and ' : ', ')}
                    <code className="font-mono font-medium">{col}</code>
                  </Fragment>
                ))}
                .
              </p>
            </div>
          )}
        </div>
      )}

      {/* Workspace Preset */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={presetSelectId} className="block text-xs font-medium text-slate-700">
            Workspace preset
          </label>
          <a
            href={serializeRoute({ screen: 'presets', params: {} })}
            onClick={(event) => {
              if (!onManagePresets || isModifiedClick(event)) return;
              event.preventDefault();
              onManagePresets();
            }}
            className="inline-flex items-center gap-0.5 text-[11px] font-medium text-indigo-700 hover:text-indigo-900 hover:underline"
          >
            Manage all presets
            <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
          </a>
        </div>
        <div className="flex items-start gap-2">
          <QueryBackedSelect
            ref={presetSelectRef}
            id={presetSelectId}
            isLoading={presetsQueryStatus?.isLoading}
            error={presetsQueryStatus?.error}
            isFetching={presetsQueryStatus?.isFetching}
            onRetry={presetsQueryStatus?.onRetry}
            loadingLabel="Loading presets…"
            errorTitle="Could not load transform presets"
            stateClassName="flex-1 min-w-0"
            fallbackContent={
              effectiveRule.preset_id ? (
                <p className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-700">
                  Selected preset preserved:{' '}
                  <code className="font-mono">{effectiveRule.preset_id}</code>
                </p>
              ) : undefined
            }
            aria-invalid={Boolean(activePresetBlockReason) || undefined}
            aria-describedby={activePresetBlockReason ? presetBlockAlertId : undefined}
            disabled={!editable}
            value={effectiveRule.preset_id ?? ''}
            onChange={(e) => handlePresetChange(e.target.value)}
            className={`flex-1 min-w-0 rounded-md px-2.5 py-1.5 text-xs ${
              activePresetBlockReason
                ? 'border-rose-500 text-rose-900 focus:border-rose-600 focus:ring-rose-500'
                : ''
            }`}
          >
            <option value="">Custom / no preset</option>
            <TransformPresetOptions
              presets={availablePresets}
              disabledPresetReasons={blockedPresetReasons}
            />
          </QueryBackedSelect>
          {canAuthor && editable && (
            <OutlinedButton
              ref={savePresetButtonRef}
              type="button"
              aria-expanded={presetFormMode === 'create'}
              aria-controls={presetFormMode === 'create' ? presetFormId : undefined}
              onClick={openSavePresetForm}
              size="sm"
              className="shrink-0 whitespace-nowrap"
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
                  aria-expanded={presetFormMode === 'edit'}
                  aria-controls={presetFormMode === 'edit' ? presetFormId : undefined}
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
                  triggerIcon={<Trash className="h-3 w-3" aria-hidden="true" />}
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

        {activePresetBlockReason && (
          <div
            id={presetBlockAlertId}
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] font-medium text-rose-800"
          >
            <span className="min-w-0 flex-1">{activePresetBlockReason}</span>
            {editable && (
              <button
                type="button"
                onClick={() => {
                  armBlockedPresetFocusRestore();
                  handleActionChange(safeReplacementAction);
                }}
                className="shrink-0 rounded-md border border-indigo-600 bg-white px-2 py-0.5 text-[11px] font-medium text-indigo-700 hover:bg-indigo-50 whitespace-nowrap"
              >
                Use {safeReplacementAction}
              </button>
            )}
          </div>
        )}

        {presetError && !presetFormMode && presetError !== activePresetBlockReason && (
          <p role="alert" className="text-xs text-rose-700">
            {presetError}
          </p>
        )}

        {/* Inline Save / Edit Preset Form */}
        {presetFormMode && (
          <form
            id={presetFormId}
            onSubmit={(e) => void handlePresetFormSubmit(e)}
            data-testid="preset-save-form"
            className="mt-2 rounded-lg border border-indigo-200 bg-indigo-50/50 p-3 space-y-2"
          >
            <p className="text-xs font-semibold text-indigo-950">
              {presetFormMode === 'edit' ? 'Update custom preset' : 'Save as workspace preset'}
            </p>
            <FormField
              id={presetNameInputId}
              label="Preset name"
              labelClassName="text-[11px]"
              error={presetNameError}
              className="space-y-1"
            >
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  value={presetName}
                  onChange={(e) => {
                    setPresetName(e.target.value);
                    if (presetNameError) setPresetNameError(null);
                  }}
                  placeholder="e.g., Clinical DOB ±60d"
                  className="w-full rounded-md px-2 py-1 text-xs"
                />
              )}
            </FormField>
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
            {activeConsistentWith && (
              <div
                role="note"
                data-testid="preset-consistent-with-notice"
                className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-xs text-amber-900"
              >
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" aria-hidden="true" />
                <p className="leading-snug">
                  Column binding{' '}
                  <code className="font-mono font-medium">{activeConsistentWith}</code> is
                  table-specific and will not be saved in this workspace preset. This column rule
                  keeps its binding.
                </p>
              </div>
            )}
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
                  setPresetNameError(null);
                  setPresetError(null);
                  target?.focus();
                }}
                size="sm"
              >
                Cancel
              </OutlinedButton>
              <ActionButton
                type="submit"
                disabled={
                  hasActiveLinkGroupError ||
                  hasInvalidTemplate ||
                  hasInvalidNumeric ||
                  hasInvalidFindAndReplace
                }
                pending={createPreset.isPending || updatePreset.isPending}
                pendingLabel="Saving…"
                preserveFocusWhenPending
                size="sm"
              >
                {presetFormMode === 'edit' ? 'Save changes' : 'Create preset'}
              </ActionButton>
            </div>
          </form>
        )}
      </div>

      {/* Action */}
      <ActionGuardrailField
        id={actionSelectId}
        label="Action"
        value={effectiveRule.action}
        actions={availableActions}
        forbiddenSet={lowerEnvForbiddenSet}
        isCurrentActionForbidden={isCurrentActionForbidden}
        disabled={!editable}
        onChange={(nextValue) => handleActionChange(nextValue as ColumnAction)}
        safeReplacementAction={safeReplacementAction}
        showQuickFix={editable}
        onApplySafeReplacement={handleActionChange}
        forbiddenReason={forbiddenActionReason}
        blockedHint={blockedActionsHint}
        containerClassName="space-y-1.5"
        controlRowClassName="flex items-center gap-2"
        selectClassName="min-w-0 flex-1 rounded-md px-2.5 py-1.5 text-xs"
        quickFixButtonClassName="px-2.5 py-1.5 text-xs"
      />

      {/* Key name (tokenize, fake, date_shift, consistent character_scramble) */}
      {actionSupportsKeyName(effectiveRule.action, params) && (
        <KeyReferenceField
          id={keyInputId}
          label="Key name"
          emptyOptionLabel="Select key…"
          placeholder="patient-token-key"
          value={effectiveRule.key_name}
          tokenizationKeys={tokenizationKeys}
          canReadKeys={canReadKeys}
          keysQueryStatus={keysQueryStatus}
          editable={editable}
          onChange={(nextKey) => applyRulePatch({ key_name: nextKey, preset_id: null })}
        />
      )}

      {/* Action-specific parameters (shared leaf parameter editor) */}
      {isTemplateAction && templateValidation && (
        <TemplateEditorSection
          policyId={policyId}
          snapshotId={snapshotId}
          environment={environment}
          tableRule={tableRule}
          columnRule={effectiveRule}
          catalogClassifications={catalogClassifications}
          editable={editable}
          canPreview={canPreview}
          templateExpr={templateExpr}
          preserveNulls={templatePreserveNulls}
          onNullRef={templateOnNullRef}
          validation={templateValidation}
          onTemplateExprChange={(nextExpr) =>
            updateParams({
              template: nextExpr,
              preserve_nulls: templatePreserveNulls,
              on_null_reference: templateOnNullRef,
            })
          }
          onPreserveNullsChange={(nextPreserveNulls) =>
            updateParams({
              template: templateExpr,
              preserve_nulls: nextPreserveNulls,
              on_null_reference: templateOnNullRef,
            })
          }
          onOnNullRefChange={(nextOnNullRef) =>
            updateParams({
              template: templateExpr,
              preserve_nulls: templatePreserveNulls,
              on_null_reference: nextOnNullRef,
            })
          }
          conditionalOverridePreview={
            conditionalOverride
              ? {
                  rowRuleIndex: conditionalOverride.rowRuleIndex,
                  predicate: draftPredicate,
                }
              : undefined
          }
        />
      )}
      {isNumericAction && (
        <NumericRuleEditorSection
          policyId={policyId}
          snapshotId={snapshotId}
          environment={environment}
          tableRule={tableRule}
          columnRule={effectiveRule}
          mode={numericMode}
          values={numericDraftValues}
          joinOptions={numericJoinOptions}
          childNumericColumns={numericChildColumns}
          parentCatalogColumns={numericParentCatalogColumns}
          algebraicValidation={algebraicValidation}
          crossTableValidation={crossTableValidation}
          editable={editable}
          canPreview={canPreview}
          showLivePreview={!docked}
          conditionalOverridePreview={
            conditionalOverride
              ? {
                  rowRuleIndex: conditionalOverride.rowRuleIndex,
                  predicate: draftPredicate,
                }
              : undefined
          }
          onChangeValues={handleNumericValuesChange}
          onSelectChildTable={handleNumericSelectChildTable}
          onSelectJoin={handleNumericSelectJoin}
        />
      )}
      {!isSemiStructured && !isRegexMask && !isTemplateAction && !isNumericAction && (
        <LeafTransformParamsEditor
          action={effectiveRule.action}
          params={params}
          editable={editable}
          maxKeepLast={maxKeepLast}
          isLowerEnvPhiDirect={isLowerEnvPhiDirect}
          environment={environment}
          draftSourceKey={draftSourceKey}
          onChange={updateParams}
          flushRef={flushTopLevelDraftsRef}
          tableColumns={availableTableColumns}
          currentColumnName={effectiveRule.column}
          partitionSummary={
            (docked ? dockedPreviewColumnResult : previewColumnResult)?.partition_summary ?? null
          }
          dpSummary={(docked ? dockedPreviewColumnResult : previewColumnResult)?.dp_summary ?? null}
          continuousSummary={
            (docked ? dockedPreviewColumnResult : previewColumnResult)?.continuous_summary ?? null
          }
          extraContinuousContent={
            <div className="space-y-1.5">
              <FormField
                id={linkGroupInputId}
                label="Link group"
                error={linkGroupError}
                className="space-y-1"
              >
                {(controlProps) => (
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    <ClearableTextInput
                      {...controlProps}
                      disabled={!editable}
                      list={linkGroupDatalistId}
                      value={linkGroupInputValue}
                      maxLength={64}
                      placeholder="e.g. comp_pair"
                      clearLabel="Clear link group"
                      clearButtonContent="Clear"
                      containerClassName="min-w-0 flex-1"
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
                    {!linkGroupError && activeLinkGroup && siblingLinkedColumns.length > 0 && (
                      <div className="flex flex-wrap gap-1.5" data-testid="link-group-siblings">
                        {siblingLinkedColumns.map((sibling) => (
                          <span
                            key={sibling}
                            className="inline-flex items-center rounded-md border border-indigo-200 bg-indigo-50 px-2 py-1 font-mono text-[11px] font-medium text-indigo-900"
                          >
                            {sibling}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </FormField>

              {!linkGroupError && (
                <p className="text-[11px] text-slate-500">
                  Jointly fits covariance across linked numeric columns.
                </p>
              )}
            </div>
          }
          extraFakeContent={
            <div className="space-y-1.5">
              <FormField
                id={linkGroupInputId}
                label="Link group"
                error={linkGroupError}
                className="space-y-1"
              >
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
                  size="sm"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  Add rule
                </OutlinedButton>
              )}
            </div>
            <p className="text-[11px] text-slate-500">
              Evaluated in order using{' '}
              {effectiveRule.action === 'json_mask'
                ? 'JSONPath (e.g. $.patient.ssn)'
                : effectiveRule.action === 'html_mask'
                  ? 'lenient HTML5 XPath (e.g. //span/@data-mrn; supports void tags, boolean/unquoted attrs, case-insensitive matching)'
                  : 'XPath (e.g. /record/patient/ssn)'}
              . Nested composite rules are not allowed.
            </p>
            {isLowerEnvSensitive && (
              <p
                data-testid="semi-structured-lower-env-guardrail"
                className="text-[11px] text-slate-500"
              >
                In <span className="font-mono">lower-env</span>,{' '}
                <span className="font-mono">{effectiveRule.classification}</span> columns block{' '}
                {isLowerEnvSecret
                  ? 'keep, cast, redact, generalize, and noise leaf actions.'
                  : 'keep, cast, generalize, and noise leaf actions (redact keep_last is capped at 4).'}
              </p>
            )}
          </div>

          {/* Ordered Path Rule Cards */}
          <div className="space-y-2.5">
            {currentPathRules.map((sub, idx) => {
              const subParams = sub.transform_params ?? null;
              const trimmedPath = sub.path.trim();
              const pathSyntaxHint =
                trimmedPath.length === 0
                  ? 'Path expression is required.'
                  : effectiveRule.action === 'json_mask' && !trimmedPath.startsWith('$')
                    ? 'JSONPath must start with `$`.'
                    : (effectiveRule.action === 'xml_mask' ||
                          effectiveRule.action === 'html_mask') &&
                        !trimmedPath.startsWith('/')
                      ? 'XPath must start with `/`.'
                      : null;

              const pathRuleLabel = trimmedPath
                ? `path rule ${trimmedPath}`
                : `path rule ${idx + 1}`;
              const pathDeleteRef = getPathRuleDeleteBtnRef(idx);
              const pathFallbackRef = pathRuleReorderFocus.getItemFallbackRef(idx);
              const setPathDeleteBtnRef = (node: HTMLButtonElement | null) => {
                pathDeleteRef(node);
                pathFallbackRef(node);
              };
              const isLeafActionBlocked = isLowerEnvLeafActionBlocked(sub.action, columnContext);
              const leafActionBlockedId = `${pathRuleIdPrefix}-${idx}-blocked-action`;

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
                        <ReorderButtons
                          index={idx}
                          totalCount={currentPathRules.length}
                          moveUpLabel={`Move path rule ${idx + 1} up`}
                          moveDownLabel={`Move path rule ${idx + 1} down`}
                          itemLabel={pathRuleLabel}
                          onMove={(delta) => handleMovePathRule(idx, delta)}
                          reorderFocus={pathRuleReorderFocus}
                          variant="ghost"
                        />
                        <button
                          ref={setPathDeleteBtnRef}
                          type="button"
                          aria-label={`Delete path rule ${idx + 1}`}
                          disabled={currentPathRules.length <= 1}
                          onClick={() => handleDeletePathRule(idx)}
                          className="rounded p-1 text-slate-500 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-35"
                        >
                          <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  </div>

                  <FormField
                    id={`${pathRuleIdPrefix}-${idx}`}
                    label={
                      effectiveRule.action === 'json_mask'
                        ? 'JSONPath expression'
                        : 'XPath expression'
                    }
                    labelClassName="text-[11px]"
                    error={pathSyntaxHint}
                    errorLive="polite"
                    className="space-y-1"
                  >
                    {(controlProps) => (
                      <TextInput
                        {...controlProps}
                        disabled={!editable}
                        value={sub.path}
                        placeholder={
                          effectiveRule.action === 'json_mask'
                            ? '$.patient.ssn'
                            : effectiveRule.action === 'html_mask'
                              ? '//span/@data-mrn'
                              : '/record/patient/ssn'
                        }
                        onChange={(e) => handleUpdatePathRule(idx, { path: e.target.value })}
                        className="w-full rounded-md bg-white px-2.5 py-1.5 font-mono text-xs"
                      />
                    )}
                  </FormField>

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <label className="block text-[11px] font-medium text-slate-700">
                      Leaf action
                      <Select
                        disabled={!editable}
                        aria-invalid={isLeafActionBlocked || undefined}
                        aria-describedby={isLeafActionBlocked ? leafActionBlockedId : undefined}
                        value={sub.action}
                        onChange={(e) =>
                          handleUpdatePathRule(idx, {
                            action: e.target.value as ColumnAction,
                          })
                        }
                        className="mt-1 w-full rounded-md bg-white px-2 py-1.5 text-xs"
                      >
                        {LEAF_COLUMN_ACTIONS.map((leaf) => {
                          const disabledOption = !allowedLowerEnvLeafActionSet.has(leaf);
                          return (
                            <option key={leaf} value={leaf} disabled={disabledOption}>
                              {leaf}
                              {disabledOption ? ' (blocked in lower-env)' : ''}
                            </option>
                          );
                        })}
                      </Select>
                    </label>

                    {actionSupportsKeyName(sub.action, subParams) && (
                      <KeyReferenceField
                        label="Key reference"
                        emptyOptionLabel="Default preview key"
                        placeholder="patient-key"
                        value={sub.key_name}
                        tokenizationKeys={tokenizationKeys}
                        canReadKeys={canReadKeys}
                        keysQueryStatus={keysQueryStatus}
                        editable={editable}
                        compact
                        showUnregisteredBadge
                        onChange={(nextKey) =>
                          handleUpdatePathRule(idx, {
                            key_name: nextKey?.trim() || undefined,
                          })
                        }
                      />
                    )}
                  </div>

                  {isLeafActionBlocked && (
                    <p
                      id={leafActionBlockedId}
                      role="alert"
                      data-testid={`path-rule-${idx}-blocked-action-warning`}
                      className="flex items-start gap-1.5 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900"
                    >
                      <TriangleExclamationPoint
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600"
                        aria-hidden="true"
                      />
                      <span>
                        Leaf action <span className="font-mono">{sub.action}</span> is blocked in{' '}
                        <span className="font-mono">lower-env</span> for{' '}
                        <span className="font-mono">{effectiveRule.classification}</span> columns.
                        Choose an allowed action before saving.
                      </span>
                    </p>
                  )}

                  {/* Leaf-specific parameters via shared LeafTransformParamsEditor */}
                  <LeafTransformParamsEditor
                    action={sub.action}
                    params={subParams}
                    editable={editable}
                    maxKeepLast={maxKeepLast}
                    isLowerEnvPhiDirect={isLowerEnvPhiDirect}
                    environment={environment}
                    draftSourceKey={`${draftSourceKey}:path-${idx}`}
                    compact
                    onChange={(nextSubParams) =>
                      handleUpdatePathRule(idx, {
                        transform_params: nextSubParams ?? undefined,
                      })
                    }
                  />
                </div>
              );
            })}
          </div>

          {/* Pending Path Diff Preview */}
          {pendingPathDiffs.length > 0 && (
            <section
              aria-label="Pending path diff preview"
              data-testid="pending-path-diff-preview"
              className="rounded-lg border border-slate-200 bg-white p-3 space-y-2"
            >
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                Pending path diff preview
              </h3>
              <div className="divide-y divide-slate-100 text-xs">
                {pendingPathDiffs.map((pd) => (
                  <div
                    key={`${pd.changeType}-${pd.path}`}
                    className="flex flex-wrap items-center justify-between gap-2 py-1.5 first:pt-0 last:pb-0"
                  >
                    <span className="font-mono text-[11px] font-medium text-slate-700">
                      {pd.path}
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                      {pd.before !== null && (
                        <span className="rounded border border-rose-200/70 bg-rose-50 px-1.5 py-0.5 text-rose-700">
                          {pd.before}
                        </span>
                      )}
                      {pd.before !== null && pd.after !== null && (
                        <span className="text-slate-400" aria-hidden="true">
                          →
                        </span>
                      )}
                      {pd.after !== null && (
                        <span className="rounded border border-emerald-200/70 bg-emerald-50 px-1.5 py-0.5 text-emerald-700">
                          {pd.after}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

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
                In <span className="font-mono">lower-env</span>,{' '}
                {isLowerEnvSecret
                  ? 'raw passthrough and redaction on parse errors are blocked for secret columns.'
                  : 'raw passthrough on parse errors is blocked for sensitive columns.'}
              </p>
            )}
          </div>
        </div>
      )}
      {isCsvMask && (
        <div data-testid="csv-mask-rules" className="space-y-4">
          {/* Delimiter & Quoting Controls */}
          <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/70 p-3">
            <div className="grid grid-cols-[minmax(0,5fr)_minmax(0,7fr)] gap-2.5">
              <FormField
                id={`${csvRuleIdPrefix}-delimiter`}
                label="Delimiter"
                labelClassName="text-[11px]"
                error={csvDelimiterError}
                errorLive="polite"
                className="space-y-1"
              >
                {(controlProps) => (
                  <div className="space-y-1.5">
                    <Select
                      id={controlProps.id}
                      invalid={Boolean(csvDelimiterError) && !isCustomCsvDelimiter}
                      aria-invalid={
                        Boolean(csvDelimiterError) && !isCustomCsvDelimiter ? true : undefined
                      }
                      aria-describedby={controlProps['aria-describedby']}
                      data-testid="csv-delimiter-select"
                      disabled={!editable}
                      value={csvDelimiterSelectValue}
                      onChange={(e) => {
                        const selected = e.target.value;
                        if (selected === CSV_CUSTOM_SENTINEL) {
                          setCustomCsvDelimiterScope(csvScopeKey);
                          return;
                        }
                        setCustomCsvDelimiterScope(null);
                        updateCsvMaskParams({ delimiter: selected });
                      }}
                      className="w-full rounded-md bg-white px-2 py-1.5 text-xs"
                    >
                      {CSV_DELIMITER_PRESETS.map((preset) => (
                        <option key={preset.label} value={preset.value}>
                          {preset.label}
                        </option>
                      ))}
                      <option value={CSV_CUSTOM_SENTINEL}>Custom</option>
                    </Select>
                    {isCustomCsvDelimiter && (
                      <TextInput
                        invalid={Boolean(csvDelimiterError)}
                        aria-label="Custom delimiter character"
                        aria-describedby={controlProps['aria-describedby']}
                        data-testid="csv-delimiter-input"
                        disabled={!editable}
                        value={currentCsvDelimiter}
                        placeholder="^"
                        onChange={(e) => {
                          setCustomCsvDelimiterScope(csvScopeKey);
                          updateCsvMaskParams({ delimiter: e.target.value });
                        }}
                        className="w-full rounded-md bg-white px-2.5 py-1.5 font-mono text-xs"
                      />
                    )}
                  </div>
                )}
              </FormField>

              <FormField
                id={`${csvRuleIdPrefix}-quote`}
                label="Quote"
                labelClassName="text-[11px]"
                error={csvQuoteError}
                errorLive="polite"
                className="space-y-1"
              >
                {(controlProps) => (
                  <div className="space-y-1.5">
                    <Select
                      id={controlProps.id}
                      invalid={Boolean(csvQuoteError) && !isCustomCsvQuote}
                      aria-invalid={Boolean(csvQuoteError) && !isCustomCsvQuote ? true : undefined}
                      aria-describedby={controlProps['aria-describedby']}
                      data-testid="csv-quote-select"
                      disabled={!editable}
                      value={csvQuoteSelectValue}
                      onChange={(e) => {
                        const selected = e.target.value;
                        if (selected === CSV_CUSTOM_SENTINEL) {
                          setCustomCsvQuoteScope(csvScopeKey);
                          return;
                        }
                        setCustomCsvQuoteScope(null);
                        updateCsvMaskParams({ quote_char: selected });
                      }}
                      className="w-full rounded-md bg-white px-2 py-1.5 text-xs"
                    >
                      {CSV_QUOTE_PRESETS.map((preset) => (
                        <option key={preset.label} value={preset.value}>
                          {preset.label}
                        </option>
                      ))}
                      <option value={CSV_CUSTOM_SENTINEL}>Custom</option>
                    </Select>
                    {isCustomCsvQuote && (
                      <TextInput
                        invalid={Boolean(csvQuoteError)}
                        aria-label="Custom quote character"
                        aria-describedby={controlProps['aria-describedby']}
                        data-testid="csv-quote-input"
                        disabled={!editable}
                        value={currentCsvQuoteChar}
                        placeholder="`"
                        onChange={(e) => {
                          setCustomCsvQuoteScope(csvScopeKey);
                          updateCsvMaskParams({ quote_char: e.target.value });
                        }}
                        className="w-full rounded-md bg-white px-2.5 py-1.5 font-mono text-xs"
                      />
                    )}
                  </div>
                )}
              </FormField>
            </div>

            <div className="space-y-1">
              <label
                className={`flex items-center gap-2 text-xs ${
                  !editable || isCsvQuotingDisabled
                    ? 'cursor-not-allowed text-slate-500'
                    : 'text-slate-700'
                }`}
              >
                <Checkbox
                  data-testid="csv-preserve-quotes-checkbox"
                  disabled={!editable || isCsvQuotingDisabled}
                  checked={currentCsvPreserveQuotes}
                  aria-describedby={
                    isCsvQuotingDisabled ? `${csvRuleIdPrefix}-quote-disabled-note` : undefined
                  }
                  onChange={(e) => updateCsvMaskParams({ preserve_quotes: e.target.checked })}
                />
                <span>Preserve quotes on originally quoted fields</span>
              </label>
              {isCsvQuotingDisabled && (
                <p
                  id={`${csvRuleIdPrefix}-quote-disabled-note`}
                  data-testid="csv-quote-disabled-note"
                  className="pl-6 text-[11px] text-slate-500"
                >
                  Quoting is disabled; fields are parsed and emitted without quote wrappers.
                </p>
              )}
            </div>
          </div>

          {/* Field Index Rules Header */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-600">
                  Field index rules
                </span>
                <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700">
                  {currentCsvIndexRules.length}{' '}
                  {currentCsvIndexRules.length === 1 ? 'rule' : 'rules'}
                </span>
              </div>
              {editable && (
                <OutlinedButton
                  ref={addCsvRuleButtonRef}
                  type="button"
                  data-testid="add-csv-index-rule-button"
                  onClick={handleAddCsvIndexRule}
                  size="sm"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  Add rule
                </OutlinedButton>
              )}
            </div>
            <p className="text-[11px] text-slate-500">
              Mask RFC 4180 delimited fields by zero-based index (0..1023). Nested composite rules
              are not allowed.
            </p>
            {isLowerEnvSensitive && (
              <p data-testid="csv-mask-lower-env-guardrail" className="text-[11px] text-slate-500">
                In <span className="font-mono">lower-env</span>,{' '}
                <span className="font-mono">{effectiveRule.classification}</span> columns block{' '}
                {isLowerEnvSecret
                  ? 'keep, cast, redact, generalize, and noise leaf actions.'
                  : 'keep, cast, generalize, and noise leaf actions (redact keep_last is capped at 4).'}
              </p>
            )}
          </div>

          {/* Ordered Field Index Rule Cards */}
          <div className="space-y-2.5">
            {currentCsvIndexRules.map((sub, idx) => {
              const subParams = sub.transform_params ?? null;
              const isDuplicateIndex = currentCsvIndexRules.some(
                (other, otherIdx) => otherIdx !== idx && other.index === sub.index,
              );
              const indexSyntaxHint =
                !Number.isInteger(sub.index) || sub.index < 0 || sub.index > 1023
                  ? 'Field index must be an integer between 0 and 1023.'
                  : isDuplicateIndex
                    ? `Duplicate field index ${sub.index}.`
                    : null;
              const csvDeleteRef = getCsvRuleDeleteBtnRef(idx);
              const csvFallbackRef = csvRuleReorderFocus.getItemFallbackRef(idx);
              const setCsvDeleteBtnRef = (node: HTMLButtonElement | null) => {
                csvDeleteRef(node);
                csvFallbackRef(node);
              };
              const isLeafActionBlocked = isLowerEnvLeafActionBlocked(sub.action, columnContext);
              const leafActionBlockedId = `${csvRuleIdPrefix}-${idx}-blocked-action`;

              return (
                <div
                  key={`csv-index-rule-${idx}`}
                  data-testid={`csv-index-rule-${idx}`}
                  className="space-y-2.5 rounded-lg border border-slate-200 bg-slate-50/70 p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-700">
                      #{idx + 1}
                    </span>
                    {editable && (
                      <div className="flex items-center gap-1">
                        <ReorderButtons
                          index={idx}
                          totalCount={currentCsvIndexRules.length}
                          moveUpLabel={`Move CSV index rule ${idx + 1} up`}
                          moveDownLabel={`Move CSV index rule ${idx + 1} down`}
                          itemLabel={`CSV field ${sub.index}`}
                          onMove={(delta) => handleMoveCsvIndexRule(idx, delta)}
                          reorderFocus={csvRuleReorderFocus}
                          variant="ghost"
                        />
                        <button
                          ref={setCsvDeleteBtnRef}
                          type="button"
                          aria-label={`Delete CSV index rule ${idx + 1}`}
                          disabled={currentCsvIndexRules.length <= 1 && !currentCsvDefaultRule}
                          onClick={() => handleDeleteCsvIndexRule(idx)}
                          className="rounded p-1 text-slate-500 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-35"
                        >
                          <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <FormField
                      id={`${csvRuleIdPrefix}-${idx}-index`}
                      label="Field index (0-based)"
                      labelClassName="text-[11px]"
                      error={indexSyntaxHint}
                      errorLive="polite"
                      className="space-y-1"
                    >
                      {(controlProps) => (
                        <TextInput
                          {...controlProps}
                          type="number"
                          min={0}
                          max={1023}
                          step={1}
                          disabled={!editable}
                          value={String(sub.index)}
                          onChange={(e) => {
                            const parsed = Number.parseInt(e.target.value, 10);
                            handleUpdateCsvIndexRule(idx, {
                              index: Number.isNaN(parsed) ? 0 : parsed,
                            });
                          }}
                          className="w-full rounded-md bg-white px-2.5 py-1.5 font-mono text-xs"
                        />
                      )}
                    </FormField>

                    <label className="block text-[11px] font-medium text-slate-700">
                      Leaf action
                      <Select
                        disabled={!editable}
                        aria-invalid={isLeafActionBlocked || undefined}
                        aria-describedby={isLeafActionBlocked ? leafActionBlockedId : undefined}
                        value={sub.action}
                        onChange={(e) =>
                          handleUpdateCsvIndexRule(idx, {
                            action: e.target.value as ColumnAction,
                          })
                        }
                        className="mt-1 w-full rounded-md bg-white px-2 py-1.5 text-xs"
                      >
                        {LEAF_COLUMN_ACTIONS.map((leaf) => {
                          const disabledOption = !allowedLowerEnvLeafActionSet.has(leaf);
                          return (
                            <option key={leaf} value={leaf} disabled={disabledOption}>
                              {leaf}
                              {disabledOption ? ' (blocked in lower-env)' : ''}
                            </option>
                          );
                        })}
                      </Select>
                    </label>
                  </div>

                  {actionSupportsKeyName(sub.action, subParams) && (
                    <KeyReferenceField
                      label="Key reference"
                      emptyOptionLabel="Default preview key"
                      placeholder="patient-key"
                      value={sub.key_name}
                      tokenizationKeys={tokenizationKeys}
                      canReadKeys={canReadKeys}
                      keysQueryStatus={keysQueryStatus}
                      editable={editable}
                      compact
                      showUnregisteredBadge
                      onChange={(nextKey) =>
                        handleUpdateCsvIndexRule(idx, {
                          key_name: nextKey?.trim() || undefined,
                        })
                      }
                    />
                  )}

                  {isLeafActionBlocked && (
                    <p
                      id={leafActionBlockedId}
                      role="alert"
                      data-testid={`csv-index-rule-${idx}-blocked-action-warning`}
                      className="flex items-start gap-1.5 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900"
                    >
                      <TriangleExclamationPoint
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600"
                        aria-hidden="true"
                      />
                      <span>
                        Leaf action <span className="font-mono">{sub.action}</span> is blocked in{' '}
                        <span className="font-mono">lower-env</span> for{' '}
                        <span className="font-mono">{effectiveRule.classification}</span> columns.
                        Choose an allowed action before saving.
                      </span>
                    </p>
                  )}

                  <LeafTransformParamsEditor
                    action={sub.action}
                    params={subParams}
                    editable={editable}
                    maxKeepLast={maxKeepLast}
                    isLowerEnvPhiDirect={isLowerEnvPhiDirect}
                    environment={environment}
                    draftSourceKey={`${draftSourceKey}:csv-${idx}`}
                    compact
                    onChange={(nextSubParams) =>
                      handleUpdateCsvIndexRule(idx, {
                        transform_params: nextSubParams ?? undefined,
                      })
                    }
                  />
                </div>
              );
            })}
          </div>

          {/* Default Rule for Unmapped Fields */}
          <div className="space-y-2.5 border-t border-slate-200 pt-3">
            {(() => {
              const isDefaultRuleBlocked =
                (isLowerEnvSensitive && !currentCsvDefaultRule) ||
                (currentCsvDefaultRule !== null &&
                  isLowerEnvLeafActionBlocked(currentCsvDefaultRule.action, columnContext));
              const defaultRuleBlockedId = `${csvRuleIdPrefix}-default-blocked-action`;
              return (
                <>
                  <label className="block text-xs font-medium text-slate-700">
                    Default rule for unmapped fields
                    <Select
                      data-testid="csv-default-rule-select"
                      disabled={!editable}
                      aria-invalid={isDefaultRuleBlocked || undefined}
                      aria-describedby={isDefaultRuleBlocked ? defaultRuleBlockedId : undefined}
                      value={currentCsvDefaultRule ? currentCsvDefaultRule.action : '__none__'}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (val === '__none__') {
                          handleUpdateCsvDefaultRule(null);
                        } else {
                          handleUpdateCsvDefaultRule({ action: val as ColumnAction });
                        }
                      }}
                      className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
                    >
                      <option value="__none__" disabled={isLowerEnvSensitive}>
                        Keep (unmasked)
                        {isLowerEnvSensitive ? ' (blocked in lower-env)' : ''}
                      </option>
                      {LEAF_COLUMN_ACTIONS.map((leaf) => {
                        const disabledOption = !allowedLowerEnvLeafActionSet.has(leaf);
                        return (
                          <option key={leaf} value={leaf} disabled={disabledOption}>
                            {leaf}
                            {disabledOption ? ' (blocked in lower-env)' : ''}
                          </option>
                        );
                      })}
                    </Select>
                  </label>

                  {isDefaultRuleBlocked && (
                    <p
                      id={defaultRuleBlockedId}
                      role="alert"
                      data-testid="csv-default-rule-blocked-warning"
                      className="flex items-start gap-1.5 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900"
                    >
                      <TriangleExclamationPoint
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600"
                        aria-hidden="true"
                      />
                      <span>
                        {currentCsvDefaultRule ? (
                          <>
                            Default rule action{' '}
                            <span className="font-mono">{currentCsvDefaultRule.action}</span> is
                            blocked in <span className="font-mono">lower-env</span> for{' '}
                            <span className="font-mono">{effectiveRule.classification}</span>{' '}
                            columns. Choose an allowed action before saving.
                          </>
                        ) : (
                          <>
                            Leaving unmapped CSV fields unmasked (
                            <span className="font-mono">keep</span>) is blocked in{' '}
                            <span className="font-mono">lower-env</span> for{' '}
                            <span className="font-mono">{effectiveRule.classification}</span>{' '}
                            columns. Choose an explicit default rule (such as{' '}
                            <span className="font-mono">null</span> or{' '}
                            <span className="font-mono">drop</span>) before saving.
                          </>
                        )}
                      </span>
                    </p>
                  )}
                </>
              );
            })()}

            {currentCsvDefaultRule && (
              <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50/70 p-2.5">
                {actionSupportsKeyName(
                  currentCsvDefaultRule.action,
                  currentCsvDefaultRule.transform_params ?? null,
                ) && (
                  <KeyReferenceField
                    label="Default rule key reference"
                    emptyOptionLabel="Default preview key"
                    placeholder="patient-key"
                    value={currentCsvDefaultRule.key_name}
                    tokenizationKeys={tokenizationKeys}
                    canReadKeys={canReadKeys}
                    keysQueryStatus={keysQueryStatus}
                    editable={editable}
                    compact
                    showUnregisteredBadge
                    onChange={(nextKey) =>
                      handleUpdateCsvDefaultRule({
                        key_name: nextKey?.trim() || undefined,
                      })
                    }
                  />
                )}
                <LeafTransformParamsEditor
                  action={currentCsvDefaultRule.action}
                  params={currentCsvDefaultRule.transform_params ?? null}
                  editable={editable}
                  maxKeepLast={maxKeepLast}
                  isLowerEnvPhiDirect={isLowerEnvPhiDirect}
                  environment={environment}
                  draftSourceKey={`${draftSourceKey}:csv-default`}
                  compact
                  onChange={(nextSubParams) =>
                    handleUpdateCsvDefaultRule({
                      transform_params: nextSubParams ?? undefined,
                    })
                  }
                />
              </div>
            )}
          </div>

          {/* Parse Error Fallback Selector */}
          <div className="space-y-1.5 border-t border-slate-200 pt-3">
            <label className="block text-xs font-medium text-slate-700">
              Parse error fallback
              <Select
                data-testid="csv-parse-error-fallback-select"
                disabled={!editable}
                value={currentParseErrorFallback}
                onChange={(e) =>
                  updateCsvMaskParams({
                    on_parse_error: e.target.value as ParseErrorFallback,
                  })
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
                In <span className="font-mono">lower-env</span>,{' '}
                {isLowerEnvSecret
                  ? 'raw passthrough and redaction on parse errors are blocked for secret columns.'
                  : 'raw passthrough on parse errors is blocked for sensitive columns.'}
              </p>
            )}
          </div>
        </div>
      )}
      {isRegexMask && (
        <div data-testid="regex-mask-rules" className="space-y-4">
          {/* Regex Rules Header */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-600">
                  Regex rules
                </span>
                <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700">
                  {currentRegexRules.length} {currentRegexRules.length === 1 ? 'rule' : 'rules'}
                </span>
              </div>
              {editable && (
                <OutlinedButton
                  ref={addRegexRuleButtonRef}
                  type="button"
                  data-testid="add-regex-rule-button"
                  onClick={handleAddRegexRule}
                  size="sm"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  Add rule
                </OutlinedButton>
              )}
            </div>
            <p className="text-[11px] text-slate-500">
              Evaluated in order using linear-time regex. Capture groups{' '}
              <code className="font-mono">(...)</code> map positionally to leaf sub-generators.
            </p>
          </div>

          {/* Ordered Regex Rule Cards */}
          <div className="space-y-3">
            {currentRegexRules.map((rule, idx) => {
              const inspection = inspectRegexPattern(rule.pattern);
              const arityError =
                inspection.valid && inspection.captureGroupCount !== rule.groups.length
                  ? `Pattern has ${inspection.captureGroupCount} capture group(s) but ${rule.groups.length} group rule(s) are configured.`
                  : null;
              const patternError = !inspection.valid ? inspection.error : arityError;

              const trimmedPattern = rule.pattern.trim();
              const regexRuleLabel = trimmedPattern
                ? `regex rule ${trimmedPattern}`
                : `regex rule ${idx + 1}`;
              const regexDeleteRef = getRegexRuleDeleteBtnRef(idx);
              const regexFallbackRef = regexRuleReorderFocus.getItemFallbackRef(idx);
              const setRegexDeleteBtnRef = (node: HTMLButtonElement | null) => {
                regexDeleteRef(node);
                regexFallbackRef(node);
              };

              return (
                <div
                  key={`regex-rule-${idx}`}
                  data-testid={`regex-rule-${idx}`}
                  className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-700">
                      #{idx + 1}
                    </span>
                    {editable && (
                      <div className="flex items-center gap-1">
                        <ReorderButtons
                          index={idx}
                          totalCount={currentRegexRules.length}
                          moveUpLabel={`Move regex rule ${idx + 1} up`}
                          moveDownLabel={`Move regex rule ${idx + 1} down`}
                          itemLabel={regexRuleLabel}
                          onMove={(delta) => handleMoveRegexRule(idx, delta)}
                          reorderFocus={regexRuleReorderFocus}
                          variant="ghost"
                        />
                        <button
                          ref={setRegexDeleteBtnRef}
                          type="button"
                          aria-label={`Delete regex rule ${idx + 1}`}
                          disabled={currentRegexRules.length <= 1}
                          onClick={() => handleDeleteRegexRule(idx)}
                          className="rounded p-1 text-slate-500 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-35"
                        >
                          <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Pattern Input */}
                  <div className="space-y-1">
                    <FormField
                      id={`${regexRuleIdPrefix}-${idx}`}
                      label="Pattern"
                      labelClassName="text-[11px]"
                      error={patternError}
                      errorLive="polite"
                      className="space-y-1"
                    >
                      {(controlProps) => (
                        <TextInput
                          {...controlProps}
                          data-testid={`regex-pattern-input-${idx}`}
                          disabled={!editable}
                          value={rule.pattern}
                          placeholder="^ProductId:([0-9]{3})-BuyerId:([0-9]{3})$"
                          onChange={(e) => handleUpdateRegexPattern(idx, e.target.value)}
                          className="w-full rounded-md bg-white px-2.5 py-1.5 font-mono text-xs"
                        />
                      )}
                    </FormField>
                    {inspection.valid && !arityError && (
                      <p
                        data-testid={`regex-pattern-capture-summary-${idx}`}
                        className="flex items-center gap-1.5 text-[11px] text-slate-600"
                      >
                        <CircleCheck
                          className="h-3.5 w-3.5 shrink-0 text-emerald-700"
                          aria-hidden="true"
                        />
                        <span>
                          {inspection.captureGroupCount} top-level capture{' '}
                          {inspection.captureGroupCount === 1 ? 'group' : 'groups'} detected
                          (non-capturing and nested groups preserved).
                        </span>
                      </p>
                    )}
                  </div>

                  {/* Capture Groups */}
                  {rule.groups.length > 0 && (
                    <div className="space-y-2">
                      <span className="block text-[11px] font-medium text-slate-700">
                        Capture groups
                      </span>
                      <div className="space-y-2">
                        {rule.groups.map((grp, gIdx) => {
                          const grpParams = grp.transform_params ?? null;
                          return (
                            <div
                              key={`regex-rule-${idx}-group-${gIdx}`}
                              data-testid={`regex-rule-${idx}-group-${gIdx}`}
                              className="rounded-md border border-slate-200 bg-white p-2.5 space-y-2"
                            >
                              <div className="flex items-center gap-2">
                                <span className="inline-flex shrink-0 items-center rounded bg-sky-50 px-1.5 py-0.5 text-[11px] font-semibold text-sky-800 border border-sky-200/80">
                                  Group {gIdx + 1}
                                </span>
                                <Select
                                  aria-label={`Rule ${idx + 1} Group ${gIdx + 1} action`}
                                  disabled={!editable}
                                  value={grp.action}
                                  onChange={(e) =>
                                    handleUpdateRegexGroup(idx, gIdx, {
                                      action: e.target.value as ColumnAction,
                                    })
                                  }
                                  className="min-w-0 flex-1 rounded-md bg-white px-2 py-1 text-xs"
                                >
                                  {LEAF_COLUMN_ACTIONS.map((leaf) => {
                                    const disabledOption = !allowedRegexGroupActionSet.has(leaf);
                                    return (
                                      <option key={leaf} value={leaf} disabled={disabledOption}>
                                        {leaf}
                                        {disabledOption ? ' (blocked in lower-env)' : ''}
                                      </option>
                                    );
                                  })}
                                </Select>
                              </div>

                              {actionSupportsKeyName(grp.action, grpParams) && (
                                <KeyReferenceField
                                  label="Key reference"
                                  emptyOptionLabel="Default preview key"
                                  placeholder="patient-key"
                                  value={grp.key_name}
                                  tokenizationKeys={tokenizationKeys}
                                  canReadKeys={canReadKeys}
                                  keysQueryStatus={keysQueryStatus}
                                  editable={editable}
                                  compact
                                  showUnregisteredBadge
                                  onChange={(nextKey) =>
                                    handleUpdateRegexGroup(idx, gIdx, {
                                      key_name: nextKey?.trim() || undefined,
                                    })
                                  }
                                />
                              )}

                              <LeafTransformParamsEditor
                                action={grp.action}
                                params={grpParams}
                                editable={editable}
                                maxKeepLast={maxKeepLast}
                                isLowerEnvPhiDirect={isLowerEnvPhiDirect}
                                environment={environment}
                                draftSourceKey={`${draftSourceKey}:regex-${idx}-group-${gIdx}`}
                                compact
                                onChange={(nextGrpParams) =>
                                  handleUpdateRegexGroup(idx, gIdx, {
                                    transform_params: nextGrpParams ?? undefined,
                                  })
                                }
                              />
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Replace all matches */}
          <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
            <Checkbox
              data-testid="regex-replace-all-checkbox"
              disabled={!editable}
              checked={currentReplaceAll}
              onChange={(e) =>
                updateRegexMaskParams(currentRegexRules, e.target.checked, currentNoMatchFallback)
              }
            />
            <span className="font-medium">Replace all matches</span>
          </label>

          {/* No-match fallback */}
          <div className="space-y-1.5 border-t border-slate-200 pt-3">
            <label className="block text-xs font-medium text-slate-700">
              No-match fallback
              <Select
                data-testid="no-match-fallback-select"
                disabled={!editable}
                value={currentNoMatchFallback}
                onChange={(e) =>
                  updateRegexMaskParams(
                    currentRegexRules,
                    currentReplaceAll,
                    e.target.value as NoMatchFallback,
                  )
                }
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
              >
                {NO_MATCH_FALLBACKS.map((fb) => {
                  const disabledOption =
                    (isLowerEnvSensitive && fb === 'keep') || (isLowerEnvSecret && fb === 'redact');
                  return (
                    <option key={fb} value={fb} disabled={disabledOption}>
                      {formatNoMatchFallback(fb)}
                      {disabledOption ? ' (blocked in lower-env)' : ''}
                    </option>
                  );
                })}
              </Select>
            </label>
            {isLowerEnvSensitive && (
              <p className="flex items-center gap-1.5 text-[11px] text-slate-500">
                <Info className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
                <span>Raw passthrough is blocked in lower-env.</span>
              </p>
            )}
          </div>
        </div>
      )}
      {(effectiveRule.action === 'keep' ||
        effectiveRule.action === 'null' ||
        effectiveRule.action === 'drop') && (
        <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
          No additional transform parameters for action{' '}
          <code className="font-mono font-semibold text-slate-800">{effectiveRule.action}</code>.
        </p>
      )}
    </>,
  );
});
