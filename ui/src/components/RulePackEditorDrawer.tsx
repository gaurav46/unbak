import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type RefObject,
  type SubmitEvent,
} from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { Plus, RefreshCw, Sparkles, Trash, TriangleExclamationPoint, X } from 'lucide-react';
import { errorMessage } from '../api/client';
import { useCreateTransformPreset, useTransformPresets } from '../api/hooks';
import type {
  ClassificationLabel,
  ClassificationRulePackRecord,
  ColumnAction,
  ColumnRule,
  ColumnTypeClass,
  CreateTransformPresetRequest,
  SecretRef,
  TransformParams,
  TransformPresetRecord,
} from '../api/types';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useOptionalSession } from '../context/SessionContext';
import { formatClassificationLabel, formatColumnAction } from '../lib/presentation';
import {
  actionSupportsKeyName,
  formatTransformParamsForDiff,
  getFindAndReplaceValidationError,
  getIntegerKeyValidationError,
  LEAF_COLUMN_ACTIONS,
  sanitizeTransformParamsForAction,
  seedTransformParamsForAction,
  validateRustRegexPattern,
} from '../lib/transformParams';
import { useListRemovalFocus } from '../lib/useDismissFocusRestore';
import { useTokenizationKeyPicker } from '../lib/useTokenizationKeyPicker';
import {
  ActionButton,
  Checkbox,
  FieldError,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  Select,
  TextInput,
  focusFieldById,
  Heading,
} from './FormControls';
import { KeyReferenceField, LeafTransformParamsEditor } from './LeafTransformParamsEditor';
import { LiveStatusRegion } from './LiveStatusRegion';
import type { PickerQueryStatus } from './PickerQueryState';
import { SlideOverDrawer } from './SlideOverDrawer';
import { TransformPresetOptions } from './TransformPresetOptions';

const SENSITIVITY_LABELS: readonly ClassificationLabel[] = [
  'phi.direct',
  'phi.quasi',
  'pii',
  'secret',
  'confidential',
  'public',
  'free_text_possible_phi',
];

const COLUMN_TYPE_CLASSES: readonly ColumnTypeClass[] = [
  'string',
  'date_or_timestamp',
  'integer',
  'binary',
  'uuid',
  'any',
];

interface QuickCreatePresetDraft {
  name: string;
  action: ColumnAction;
  key_name: string;
  transform_params: TransformParams | null;
  nameError: string | null;
  submitError: string | null;
}

function emptyQuickCreateDraft(): QuickCreatePresetDraft {
  return {
    name: '',
    action: 'tokenize',
    key_name: '',
    transform_params: seedTransformParamsForAction('tokenize', null),
    nameError: null,
    submitError: null,
  };
}

function actionHasLeafParams(action: ColumnAction): boolean {
  return action !== 'keep' && action !== 'drop' && action !== 'null';
}

interface RuleDraft {
  key: string;
  id: string;
  description: string;
  label: ClassificationLabel;
  name_pattern: string;
  preferred_types: ColumnTypeClass[];
  required_types: ColumnTypeClass[];
  base_score: string;
  type_match_bonus: string;
  recommended_preset_id: string;
}

export interface RulePackFormSubmission {
  name: string;
  version: string;
  description: string;
  enabled: boolean;
  rules: ColumnRule[];
}

export interface RulePackEditorDrawerProps {
  open: boolean;
  mode: 'create' | 'edit';
  initialPack: ClassificationRulePackRecord | null;
  /**
   * Live record from the rule packs query when editing:
   * - `undefined`: conflict detection is not wired (e.g. create mode)
   * - `null`: the pack was deleted on the server while open
   * - `ClassificationRulePackRecord`: the latest server snapshot
   */
  latestPack?: ClassificationRulePackRecord | null;
  saving: boolean;
  serverError: string | null;
  onClearServerError?: () => void;
  onClose: () => void;
  onSubmit: (payload: RulePackFormSubmission) => void;
  canRescan?: boolean;
  onSubmitAndRescan?: (payload: RulePackFormSubmission) => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}

let draftKeySeq = 1;
function nextDraftKey(): string {
  draftKeySeq += 1;
  return `rule-draft-${draftKeySeq}`;
}

function emptyRuleDraft(): RuleDraft {
  return {
    key: nextDraftKey(),
    id: '',
    description: '',
    label: 'phi.direct',
    name_pattern: '',
    preferred_types: ['string'],
    required_types: [],
    base_score: '0.88',
    type_match_bonus: '0.05',
    recommended_preset_id: '',
  };
}

function ruleToDraft(rule: ColumnRule): RuleDraft {
  return {
    key: nextDraftKey(),
    id: rule.id,
    description: rule.description,
    label: rule.label,
    name_pattern: rule.name_pattern,
    preferred_types: [...(rule.preferred_types ?? [])],
    required_types: [...(rule.required_types ?? [])],
    base_score: String(rule.base_score),
    type_match_bonus: String(rule.type_match_bonus ?? 0),
    recommended_preset_id: rule.recommended_preset_id ?? '',
  };
}

function buildInitialDrafts(pack: ClassificationRulePackRecord | null): RuleDraft[] {
  return pack && pack.rules.length > 0 ? pack.rules.map(ruleToDraft) : [emptyRuleDraft()];
}

function serializeDraftSnapshot(
  name: string,
  version: string,
  description: string,
  enabled: boolean,
  rules: readonly RuleDraft[],
): string {
  return JSON.stringify({
    name,
    version,
    description,
    enabled,
    rules: rules.map((r) => ({
      id: r.id,
      description: r.description,
      label: r.label,
      name_pattern: r.name_pattern,
      preferred_types: [...r.preferred_types].sort(),
      required_types: [...r.required_types].sort(),
      base_score: r.base_score,
      type_match_bonus: r.type_match_bonus,
      recommended_preset_id: r.recommended_preset_id,
    })),
  });
}

export function RulePackEditorDrawer({
  open,
  mode,
  initialPack,
  latestPack,
  saving,
  serverError,
  onClearServerError,
  onClose,
  onSubmit,
  canRescan = false,
  onSubmitAndRescan,
  returnFocusRef,
}: RulePackEditorDrawerProps) {
  const queryClient = useContext(QueryClientContext);
  if (!open) return null;

  const instanceKey = `${mode}:${initialPack?.id ?? 'new'}`;
  if (queryClient) {
    return (
      <RulePackEditorDrawerWithPresets
        key={instanceKey}
        mode={mode}
        initialPack={initialPack}
        latestPack={latestPack}
        saving={saving}
        serverError={serverError}
        onClearServerError={onClearServerError}
        onClose={onClose}
        onSubmit={onSubmit}
        canRescan={canRescan}
        onSubmitAndRescan={onSubmitAndRescan}
        returnFocusRef={returnFocusRef}
      />
    );
  }
  return (
    <RulePackEditorDrawerContent
      key={instanceKey}
      mode={mode}
      initialPack={initialPack}
      latestPack={latestPack}
      saving={saving}
      serverError={serverError}
      onClearServerError={onClearServerError}
      onClose={onClose}
      onSubmit={onSubmit}
      canRescan={canRescan}
      onSubmitAndRescan={onSubmitAndRescan}
      returnFocusRef={returnFocusRef}
      presets={[]}
      presetsLoaded={false}
      presetsError={null}
      presetsFetching={false}
      creatingPreset={false}
      tokenizationKeys={[]}
      canReadKeys={false}
    />
  );
}

function RulePackEditorDrawerWithPresets(props: Omit<RulePackEditorDrawerProps, 'open'>) {
  const session = useOptionalSession();
  const canCreatePreset = session ? session.hasPermission('policies:author') : true;
  const canReadKeys = session ? session.hasPermission('keys:read') : false;
  const presetsQuery = useTransformPresets(true);
  const { tokenizationKeys, keysQueryStatus } = useTokenizationKeyPicker({
    enabled: canReadKeys,
  });
  const createPresetMutation = useCreateTransformPreset();

  const [retryingPresetsError, setRetryingPresetsError] = useState<string | null>(null);
  const currentPresetsError = presetsQuery.isError
    ? errorMessage(presetsQuery.error, 'Could not load transform presets.')
    : null;
  const presetsError =
    currentPresetsError ?? (presetsQuery.isFetching ? retryingPresetsError : null);

  return (
    <RulePackEditorDrawerContent
      {...props}
      presets={presetsQuery.data ?? []}
      presetsLoaded={presetsQuery.isSuccess}
      presetsError={presetsError}
      presetsFetching={presetsQuery.isFetching}
      onRetryPresets={() => {
        if (currentPresetsError) {
          setRetryingPresetsError(currentPresetsError);
        }
        void presetsQuery.refetch();
      }}
      creatingPreset={createPresetMutation.isPending}
      onCreatePreset={
        canCreatePreset ? (body) => createPresetMutation.mutateAsync(body) : undefined
      }
      tokenizationKeys={tokenizationKeys}
      canReadKeys={canReadKeys}
      keysQueryStatus={keysQueryStatus}
    />
  );
}

interface RulePackEditorDrawerContentProps extends Omit<RulePackEditorDrawerProps, 'open'> {
  presets: readonly TransformPresetRecord[];
  presetsLoaded: boolean;
  presetsError: string | null;
  presetsFetching: boolean;
  onRetryPresets?: () => void;
  creatingPreset: boolean;
  onCreatePreset?: (body: CreateTransformPresetRequest) => Promise<TransformPresetRecord>;
  tokenizationKeys: readonly SecretRef[];
  canReadKeys: boolean;
  keysQueryStatus?: PickerQueryStatus;
}

function RulePackEditorDrawerContent({
  mode,
  initialPack,
  latestPack,
  saving,
  serverError,
  onClearServerError,
  onClose,
  onSubmit,
  canRescan = false,
  onSubmitAndRescan,
  returnFocusRef,
  presets,
  presetsLoaded,
  presetsError,
  presetsFetching,
  onRetryPresets,
  creatingPreset,
  onCreatePreset,
  tokenizationKeys,
  canReadKeys,
  keysQueryStatus,
}: RulePackEditorDrawerContentProps) {
  const titleId = useId();
  const baseId = useId();
  const announce = useLiveAnnounce();
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const addRuleBtnRef = useRef<HTMLButtonElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const keepEditingButtonRef = useRef<HTMLButtonElement | null>(null);
  const shouldRestoreCancelFocusRef = useRef(false);
  const quickCreateToggleRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const presetSelectRefs = useRef<Map<string, HTMLSelectElement>>(new Map());
  const pendingPresetsRetryRuleKeyRef = useRef<string | null>(null);
  const quickCreateFlushParamsRef = useRef<(() => TransformParams | null) | null>(null);
  const pendingQuickCreateFocusRef = useRef<{
    ruleKey: string;
    target: 'toggle' | 'select';
  } | null>(null);

  const [initialRules] = useState<RuleDraft[]>(() => buildInitialDrafts(initialPack));
  const [name, setName] = useState(initialPack?.name ?? '');
  const [version, setVersion] = useState(initialPack?.version ?? '1.0.0');
  const [description, setDescription] = useState(initialPack?.description ?? '');
  const [enabled, setEnabled] = useState(initialPack?.enabled ?? true);
  const [rules, setRules] = useState<RuleDraft[]>(initialRules);
  const [baselineSnapshot, setBaselineSnapshot] = useState(() =>
    serializeDraftSnapshot(
      initialPack?.name ?? '',
      initialPack?.version ?? '1.0.0',
      initialPack?.description ?? '',
      initialPack?.enabled ?? true,
      initialRules,
    ),
  );
  const [baselineUpdatedAt, setBaselineUpdatedAt] = useState<string | null>(
    initialPack?.updated_at ?? null,
  );
  const [loadedPackName, setLoadedPackName] = useState<string | null>(initialPack?.name ?? null);
  const [dismissedStaleToken, setDismissedStaleToken] = useState<string | null>(null);
  const [dismissedServerError, setDismissedServerError] = useState<string | null>(null);
  const [isConfirmingDiscard, setIsConfirmingDiscard] = useState(false);
  const [submitIntent, setSubmitIntent] = useState<'save' | 'rescan'>('save');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [localError, setLocalError] = useState<string | null>(null);
  const [quickCreateIntegerKeyError, setQuickCreateIntegerKeyError] = useState<string | null>(null);
  const [localCreatedPresets, setLocalCreatedPresets] = useState<TransformPresetRecord[]>([]);
  const [quickCreateRuleKey, setQuickCreateRuleKey] = useState<string | null>(null);
  const [quickCreateDraft, setQuickCreateDraft] =
    useState<QuickCreatePresetDraft>(emptyQuickCreateDraft);

  const availablePresets = useMemo(() => {
    if (localCreatedPresets.length === 0) return presets;
    const seen = new Set(presets.map((p) => p.id));
    const extras = localCreatedPresets.filter((p) => !seen.has(p.id));
    return extras.length > 0 ? [...presets, ...extras] : presets;
  }, [presets, localCreatedPresets]);

  const presetById = useMemo(() => {
    const map = new Map<string, TransformPresetRecord>();
    for (const preset of availablePresets) {
      map.set(preset.id, preset);
    }
    return map;
  }, [availablePresets]);

  const isDirty = useMemo(
    () => serializeDraftSnapshot(name, version, description, enabled, rules) !== baselineSnapshot,
    [name, version, description, enabled, rules, baselineSnapshot],
  );

  const effectiveConfirmingDiscard = isConfirmingDiscard && isDirty && !saving;

  const isPackDeleted = mode === 'edit' && initialPack !== null && latestPack === null;
  const isPackUpdated =
    mode === 'edit' &&
    initialPack !== null &&
    latestPack !== undefined &&
    latestPack !== null &&
    latestPack.updated_at !== baselineUpdatedAt;
  const staleToken = isPackDeleted
    ? 'deleted'
    : isPackUpdated && latestPack
      ? latestPack.updated_at
      : null;
  const showStaleBanner = !saving && staleToken !== null && dismissedStaleToken !== staleToken;
  const staleBannerMessage = showStaleBanner
    ? isPackDeleted
      ? 'This pack was deleted since you opened it.'
      : 'This pack was updated since you opened it.'
    : null;

  useEffect(() => {
    if (quickCreateRuleKey !== null || creatingPreset) return;
    const pending = pendingQuickCreateFocusRef.current;
    if (!pending) return;
    pendingQuickCreateFocusRef.current = null;

    const targetElement =
      pending.target === 'select'
        ? presetSelectRefs.current.get(pending.ruleKey)
        : quickCreateToggleRefs.current.get(pending.ruleKey);

    for (const element of [targetElement, closeButtonRef.current]) {
      if (!element || !element.isConnected || element.disabled) continue;
      element.focus();
      if (document.activeElement === element) return;
    }
  }, [quickCreateRuleKey, creatingPreset]);

  useEffect(() => {
    if (presetsError !== null) return;
    const ruleKey = pendingPresetsRetryRuleKeyRef.current;
    if (!ruleKey) return;
    pendingPresetsRetryRuleKeyRef.current = null;

    const active = document.activeElement;
    if (active !== null && active !== document.body) return;

    const targetElement = presetSelectRefs.current.get(ruleKey);
    for (const element of [targetElement, closeButtonRef.current]) {
      if (!element || !element.isConnected || element.disabled) continue;
      element.focus();
      if (document.activeElement === element) return;
    }
  }, [presetsError]);

  useEffect(() => {
    if (effectiveConfirmingDiscard) {
      keepEditingButtonRef.current?.focus();
      return;
    }
    if (shouldRestoreCancelFocusRef.current) {
      shouldRestoreCancelFocusRef.current = false;
      (cancelButtonRef.current ?? closeButtonRef.current)?.focus();
    }
  }, [effectiveConfirmingDiscard]);

  useEffect(() => {
    if (!effectiveConfirmingDiscard) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      shouldRestoreCancelFocusRef.current = true;
      setIsConfirmingDiscard(false);
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [effectiveConfirmingDiscard]);

  const handleRequestClose = useCallback(() => {
    if (saving) return;
    if (isDirty) {
      if (isConfirmingDiscard) {
        keepEditingButtonRef.current?.focus();
      } else {
        setIsConfirmingDiscard(true);
      }
      return;
    }
    onClose();
  }, [saving, isDirty, isConfirmingDiscard, onClose]);

  const handleKeepEditing = () => {
    shouldRestoreCancelFocusRef.current = true;
    setIsConfirmingDiscard(false);
  };

  const handleConfirmDiscard = () => {
    shouldRestoreCancelFocusRef.current = false;
    setIsConfirmingDiscard(false);
    onClearServerError?.();
    onClose();
  };

  const { armRemovalFocus: armRuleRemovalFocus, getItemRef: getRuleRemoveBtnRef } =
    useListRemovalFocus({
      itemCount: rules.length,
      fallbackRef: addRuleBtnRef,
      fallbackToMainContent: false,
    });

  const clearBannerErrors = () => {
    setLocalError(null);
    if (serverError) {
      setDismissedServerError(serverError);
    }
    onClearServerError?.();
  };

  const clearFieldError = (fieldId: string) => {
    setFieldErrors((prev) => {
      if (!(fieldId in prev)) return prev;
      const next = { ...prev };
      delete next[fieldId];
      return next;
    });
  };

  const setFieldError = (fieldId: string, message: string) => {
    setFieldErrors((prev) => (prev[fieldId] === message ? prev : { ...prev, [fieldId]: message }));
  };

  const updateRule = (key: string, patch: Partial<RuleDraft>, fieldIdToClear?: string) => {
    clearBannerErrors();
    if (fieldIdToClear) {
      clearFieldError(fieldIdToClear);
    }
    setRules((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  };

  const handlePatternBlur = (rule: RuleDraft, fieldId: string) => {
    const trimmed = rule.name_pattern.trim();
    if (!trimmed) return;
    const regexError = validateRustRegexPattern(trimmed);
    if (regexError) {
      setFieldError(fieldId, regexError);
    } else {
      clearFieldError(fieldId);
    }
  };

  const toggleRuleType = (
    key: string,
    field: 'preferred_types' | 'required_types',
    typeClass: ColumnTypeClass,
  ) => {
    clearBannerErrors();
    setRules((prev) =>
      prev.map((r) => {
        if (r.key !== key) return r;
        const current = r[field];
        const next = current.includes(typeClass)
          ? current.filter((t) => t !== typeClass)
          : [...current, typeClass];
        return { ...r, [field]: next };
      }),
    );
  };

  const handleAddRule = () => {
    clearBannerErrors();
    setRules((prev) => [...prev, emptyRuleDraft()]);
  };

  const handleRemoveRule = (key: string, index: number) => {
    if (rules.length <= 1) return;
    armRuleRemovalFocus(index);
    clearBannerErrors();
    const removedPrefix = `${baseId}-${key}-`;
    setFieldErrors((prev) => {
      let changed = false;
      const next: Record<string, string> = {};
      for (const [fieldId, message] of Object.entries(prev)) {
        if (fieldId.startsWith(removedPrefix)) {
          changed = true;
        } else {
          next[fieldId] = message;
        }
      }
      return changed ? next : prev;
    });
    setRules((prev) => (prev.length > 1 ? prev.filter((r) => r.key !== key) : prev));
    if (quickCreateRuleKey === key) {
      pendingQuickCreateFocusRef.current = null;
      setQuickCreateRuleKey(null);
      setQuickCreateDraft(emptyQuickCreateDraft());
    }
  };

  const handleToggleQuickCreate = (ruleKey: string) => {
    pendingQuickCreateFocusRef.current = null;
    if (quickCreateRuleKey === ruleKey) {
      setQuickCreateRuleKey(null);
      setQuickCreateDraft(emptyQuickCreateDraft());
    } else {
      setQuickCreateRuleKey(ruleKey);
      setQuickCreateDraft(emptyQuickCreateDraft());
    }
  };

  const handleCancelQuickCreate = (ruleKey: string) => {
    pendingQuickCreateFocusRef.current = { ruleKey, target: 'toggle' };
    setQuickCreateRuleKey(null);
    setQuickCreateDraft(emptyQuickCreateDraft());
  };

  const handleQuickCreateSave = async (ruleKey: string) => {
    if (!onCreatePreset || creatingPreset) return;
    const trimmedName = quickCreateDraft.name.trim();
    if (!trimmedName) {
      setQuickCreateDraft((prev) => ({
        ...prev,
        nameError: 'Preset name is required.',
        submitError: null,
      }));
      focusFieldById(`${baseId}-${ruleKey}-quick-preset-name`);
      return;
    }
    const quickCreateIntKeyErr =
      quickCreateDraft.action === 'integer_key'
        ? (quickCreateIntegerKeyError ??
          getIntegerKeyValidationError(quickCreateDraft.action, quickCreateDraft.transform_params))
        : null;
    if (quickCreateIntKeyErr) {
      setQuickCreateDraft((prev) => ({
        ...prev,
        nameError: null,
        submitError: quickCreateIntKeyErr,
      }));
      return;
    }
    const flushedParams = quickCreateFlushParamsRef.current
      ? quickCreateFlushParamsRef.current()
      : quickCreateDraft.transform_params;
    const sanitizedParams = sanitizeTransformParamsForAction(
      quickCreateDraft.action,
      flushedParams,
    );
    const findAndReplaceErr = getFindAndReplaceValidationError(
      quickCreateDraft.action,
      sanitizedParams,
    );
    if (findAndReplaceErr) {
      setQuickCreateDraft((prev) => ({
        ...prev,
        nameError: null,
        submitError: findAndReplaceErr,
      }));
      return;
    }
    const keyName = actionSupportsKeyName(quickCreateDraft.action, sanitizedParams)
      ? quickCreateDraft.key_name.trim() || null
      : null;
    setQuickCreateDraft((prev) => ({ ...prev, nameError: null, submitError: null }));
    try {
      const created = await onCreatePreset({
        name: trimmedName,
        description: '',
        action: quickCreateDraft.action,
        key_name: keyName,
        transform_params: sanitizedParams,
      });
      setLocalCreatedPresets((prev) => [...prev, created]);
      updateRule(ruleKey, { recommended_preset_id: created.id }, `${baseId}-${ruleKey}-preset`);
      announce(`Preset "${created.name}" created and bound.`);
      pendingQuickCreateFocusRef.current = { ruleKey, target: 'select' };
      setQuickCreateRuleKey(null);
      setQuickCreateDraft(emptyQuickCreateDraft());
    } catch (err: unknown) {
      const message =
        err instanceof Error && err.message ? err.message : 'Failed to create transform preset.';
      setQuickCreateDraft((prev) => ({ ...prev, submitError: message }));
    }
  };

  const handleReloadLatest = () => {
    if (!latestPack) return;
    pendingQuickCreateFocusRef.current = null;
    const nextDrafts = buildInitialDrafts(latestPack);
    setName(latestPack.name);
    setVersion(latestPack.version);
    setDescription(latestPack.description);
    setEnabled(latestPack.enabled);
    setRules(nextDrafts);
    setBaselineSnapshot(
      serializeDraftSnapshot(
        latestPack.name,
        latestPack.version,
        latestPack.description,
        latestPack.enabled,
        nextDrafts,
      ),
    );
    setBaselineUpdatedAt(latestPack.updated_at);
    setLoadedPackName(latestPack.name);
    setDismissedStaleToken(null);
    setIsConfirmingDiscard(false);
    setFieldErrors({});
    clearBannerErrors();
  };

  const validateAndBuildSubmission = (): RulePackFormSubmission | null => {
    const nextFieldErrors: Record<string, string> = {};
    let firstInvalidId: string | null = null;
    const recordFieldError = (fieldId: string, message: string) => {
      if (!nextFieldErrors[fieldId]) {
        nextFieldErrors[fieldId] = message;
      }
      if (!firstInvalidId) {
        firstInvalidId = fieldId;
      }
    };

    const trimmedName = name.trim();
    if (!trimmedName) {
      recordFieldError(`${baseId}-name`, 'Pack name is required.');
    }
    const trimmedVersion = version.trim() || '1.0.0';
    if (rules.length === 0) {
      setFieldErrors(nextFieldErrors);
      setLocalError('Add at least one classification rule.');
      if (firstInvalidId) {
        focusFieldById(firstInvalidId);
      }
      return null;
    }

    const seenRuleIds = new Set<string>();
    const parsedRules: ColumnRule[] = [];
    for (let i = 0; i < rules.length; i += 1) {
      const draft = rules[i]!;
      const rulePrefix = `${baseId}-${draft.key}`;
      const ruleId = draft.id.trim();
      let ruleValid = true;
      if (!ruleId) {
        recordFieldError(`${rulePrefix}-id`, `Rule #${i + 1} requires a rule ID.`);
        ruleValid = false;
      } else {
        const normalizedRuleId = ruleId.toLowerCase();
        if (seenRuleIds.has(normalizedRuleId)) {
          recordFieldError(
            `${rulePrefix}-id`,
            `Duplicate rule ID \`${ruleId}\`. Each rule ID must be unique.`,
          );
          ruleValid = false;
        } else {
          seenRuleIds.add(normalizedRuleId);
        }
      }
      const ruleRef = ruleId ? `Rule \`${ruleId}\`` : `Rule #${i + 1}`;
      const pattern = draft.name_pattern.trim();
      if (!pattern) {
        recordFieldError(
          `${rulePrefix}-pattern`,
          `${ruleRef} requires a column name regex pattern.`,
        );
        ruleValid = false;
      } else {
        const regexError = validateRustRegexPattern(pattern);
        if (regexError) {
          recordFieldError(`${rulePrefix}-pattern`, `${ruleRef}: ${regexError}`);
          ruleValid = false;
        }
      }
      const baseScore = Number(draft.base_score);
      if (
        draft.base_score.trim() === '' ||
        !Number.isFinite(baseScore) ||
        baseScore < 0 ||
        baseScore > 1
      ) {
        recordFieldError(
          `${rulePrefix}-base-score`,
          `${ruleRef}: base score must be between 0.0 and 1.0.`,
        );
        ruleValid = false;
      }
      const typeMatchBonus = Number(draft.type_match_bonus);
      if (
        draft.type_match_bonus.trim() === '' ||
        !Number.isFinite(typeMatchBonus) ||
        typeMatchBonus < 0 ||
        typeMatchBonus > 0.5
      ) {
        recordFieldError(
          `${rulePrefix}-bonus`,
          `${ruleRef}: type match bonus must be between 0.0 and 0.5.`,
        );
        ruleValid = false;
      }
      const trimmedPresetId = draft.recommended_preset_id.trim();
      if (
        presetsLoaded &&
        presetsError === null &&
        trimmedPresetId &&
        !presetById.has(trimmedPresetId)
      ) {
        recordFieldError(
          `${rulePrefix}-preset`,
          `${ruleRef}: selected transform preset is no longer available. Choose another preset or clear the selection.`,
        );
        ruleValid = false;
      }
      if (ruleValid) {
        parsedRules.push({
          id: ruleId,
          description: draft.description.trim(),
          label: draft.label,
          name_pattern: pattern,
          preferred_types: draft.preferred_types,
          required_types: draft.required_types,
          base_score: baseScore,
          type_match_bonus: typeMatchBonus,
          ...(trimmedPresetId ? { recommended_preset_id: trimmedPresetId } : {}),
        });
      }
    }

    if (firstInvalidId) {
      setFieldErrors(nextFieldErrors);
      setLocalError(null);
      focusFieldById(firstInvalidId);
      return null;
    }

    setFieldErrors({});
    setLocalError(null);
    setDismissedServerError(null);
    return {
      name: trimmedName,
      version: trimmedVersion,
      description: description.trim(),
      enabled,
      rules: parsedRules,
    };
  };

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const submission = validateAndBuildSubmission();
    if (!submission) return;
    setSubmitIntent('save');
    onSubmit(submission);
  };

  const handleSubmitAndRescan = () => {
    if (!canRescan || !onSubmitAndRescan) return;
    const submission = validateAndBuildSubmission();
    if (!submission) return;
    setSubmitIntent('rescan');
    onSubmitAndRescan(submission);
  };

  const showSaveAndRescan = Boolean(canRescan && onSubmitAndRescan);

  const activeServerError =
    serverError && serverError !== dismissedServerError ? serverError : null;
  const displayError = localError ?? activeServerError;

  return (
    <SlideOverDrawer
      open
      onClose={handleRequestClose}
      labelledBy={titleId}
      initialFocusRef={nameInputRef}
      returnFocusRef={returnFocusRef}
      preventClose={saving}
      widthClassName="max-w-[460px]"
      header={
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-6 py-4">
          <div className="min-w-0">
            <Heading level="drawer" id={titleId}>
              {mode === 'create' ? 'Add Rule Pack' : 'Edit Rule Pack'}
            </Heading>
            <p className="mt-0.5 text-xs text-slate-600">
              {mode === 'create'
                ? 'Define custom column-name regex rules dispatched to discovery workers.'
                : `Editing ${loadedPackName ?? 'rule pack'} (compiled & validated on save).`}
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={handleRequestClose}
            disabled={saving}
            aria-label="Close rule pack editor"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:opacity-50"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      }
      formProps={{ noValidate: true, onSubmit: handleSubmit }}
      bodyClassName="space-y-5 px-6 py-5"
      footer={
        <div className="border-t border-slate-200 bg-slate-50/70 px-6 py-4 space-y-3">
          <FormErrorSummary error={displayError} />
          {effectiveConfirmingDiscard ? (
            <div
              role="group"
              aria-label="Discard unsaved rule pack changes"
              data-testid="rule-pack-discard-confirm-bar"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2"
            >
              <span className="text-xs font-medium text-amber-900">
                Discard unsaved rule pack changes?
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
            <div className="flex flex-wrap items-center justify-end gap-2">
              <OutlinedButton
                ref={cancelButtonRef}
                type="button"
                onClick={handleRequestClose}
                disabled={saving}
                size="lg"
              >
                Cancel
              </OutlinedButton>
              <ActionButton
                type="submit"
                tone={showSaveAndRescan ? 'outlined-primary' : 'primary'}
                disabled={saving && submitIntent !== 'save'}
                pending={saving && submitIntent === 'save'}
                pendingLabel="Saving…"
                size="lg"
                className="shadow-xs"
              >
                {mode === 'create' ? 'Create Rule Pack' : 'Save Rule Pack'}
              </ActionButton>
              {showSaveAndRescan && (
                <ActionButton
                  type="button"
                  tone="primary"
                  disabled={saving && submitIntent !== 'rescan'}
                  pending={saving && submitIntent === 'rescan'}
                  pendingLabel="Saving…"
                  onClick={handleSubmitAndRescan}
                  icon={<RefreshCw className="h-4 w-4" aria-hidden="true" />}
                  size="lg"
                  className="shadow-xs"
                >
                  Save &amp; Re-scan
                </ActionButton>
              )}
            </div>
          )}
        </div>
      }
    >
      <LiveStatusRegion
        message={staleBannerMessage}
        tone="warning"
        bannerTestId="rule-pack-stale-banner"
        action={
          showStaleBanner && !isPackDeleted && latestPack
            ? { label: 'Reload latest', onClick: handleReloadLatest }
            : undefined
        }
        onDismiss={() => setDismissedStaleToken(staleToken)}
        returnFocusRef={nameInputRef}
        fallbackRef={closeButtonRef}
        fallbackToMainContent={false}
        className="text-xs"
      />

      <div className="space-y-3.5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <FormField
            id={`${baseId}-name`}
            label="Pack Name"
            labelClassName="block text-xs font-semibold text-slate-700"
            error={fieldErrors[`${baseId}-name`]}
            className="sm:col-span-2"
          >
            {(controlProps) => (
              <TextInput
                ref={nameInputRef}
                {...controlProps}
                type="text"
                value={name}
                onChange={(e) => {
                  clearBannerErrors();
                  clearFieldError(`${baseId}-name`);
                  setName(e.target.value);
                }}
                placeholder="clinical-custom-ids"
                className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
                disabled={saving}
                required
              />
            )}
          </FormField>
          <div>
            <label
              htmlFor={`${baseId}-version`}
              className="block text-xs font-semibold text-slate-700"
            >
              Version
            </label>
            <TextInput
              id={`${baseId}-version`}
              type="text"
              value={version}
              onChange={(e) => {
                clearBannerErrors();
                setVersion(e.target.value);
              }}
              placeholder="1.0.0"
              className="mt-1 w-full rounded-lg px-3 py-2 font-mono text-xs"
              disabled={saving}
            />
          </div>
        </div>

        <div>
          <label
            htmlFor={`${baseId}-description`}
            className="block text-xs font-semibold text-slate-700"
          >
            Description
          </label>
          <TextInput
            id={`${baseId}-description`}
            type="text"
            value={description}
            onChange={(e) => {
              clearBannerErrors();
              setDescription(e.target.value);
            }}
            placeholder="Internal hospital MRN and regional payer identifiers"
            className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
            disabled={saving}
          />
        </div>

        <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700">
          <Checkbox
            checked={enabled}
            onChange={(e) => {
              clearBannerErrors();
              setEnabled(e.target.checked);
            }}
            disabled={saving}
          />
          <span>Enabled for discovery workers</span>
        </label>
      </div>

      <div className="border-t border-slate-200 pt-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-600">
              Column Rules ({rules.length})
            </h3>
            <p className="text-xs text-slate-600">
              Keep patterns short and simple so discovery workers compile them reliably.
            </p>
          </div>
          <OutlinedButton
            ref={addRuleBtnRef}
            type="button"
            onClick={handleAddRule}
            disabled={saving}
            className="shrink-0 whitespace-nowrap"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            Add Rule
          </OutlinedButton>
        </div>

        <div className="space-y-4">
          {rules.map((rule, index) => {
            const rulePrefix = `${baseId}-${rule.key}`;
            return (
              <fieldset
                key={rule.key}
                className="min-w-0 rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-3"
              >
                <legend className="sr-only">Rule #{index + 1}</legend>
                <div className="flex items-center justify-between gap-2">
                  <span aria-hidden="true" className="text-xs font-semibold text-slate-800">
                    Rule #{index + 1}
                  </span>
                  {rules.length > 1 && (
                    <button
                      ref={getRuleRemoveBtnRef(index)}
                      type="button"
                      onClick={() => handleRemoveRule(rule.key, index)}
                      disabled={saving}
                      aria-label={`Remove rule ${index + 1}`}
                      className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                    >
                      <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                      Remove
                    </button>
                  )}
                </div>

                <FormField
                  id={`${rulePrefix}-id`}
                  label="Rule ID"
                  labelClassName="block text-xs font-semibold text-slate-700"
                  error={fieldErrors[`${rulePrefix}-id`]}
                >
                  {(controlProps) => (
                    <TextInput
                      {...controlProps}
                      type="text"
                      value={rule.id}
                      onChange={(e) =>
                        updateRule(rule.key, { id: e.target.value }, `${rulePrefix}-id`)
                      }
                      placeholder="custom.member_mrn_ext"
                      className="mt-1 w-full rounded-lg px-3 py-2 font-mono text-xs"
                      disabled={saving}
                      required
                    />
                  )}
                </FormField>

                <FormField
                  id={`${rulePrefix}-pattern`}
                  label="Regex Pattern"
                  labelClassName="block text-xs font-semibold text-slate-700"
                  hint="Uses Rust regex syntax (case-insensitive by default). Lookarounds and backreferences are not supported."
                  hintClassName="text-slate-600"
                  error={fieldErrors[`${rulePrefix}-pattern`]}
                  errorLive="polite"
                >
                  {(controlProps) => (
                    <TextInput
                      {...controlProps}
                      type="text"
                      value={rule.name_pattern}
                      onChange={(e) =>
                        updateRule(
                          rule.key,
                          { name_pattern: e.target.value },
                          `${rulePrefix}-pattern`,
                        )
                      }
                      onBlur={() => handlePatternBlur(rule, `${rulePrefix}-pattern`)}
                      placeholder="(?:^|_)(?:member_mrn_ext|clinic_chart_id)(?:$|_)"
                      className="mt-1 w-full rounded-lg px-3 py-2 font-mono text-xs"
                      disabled={saving}
                      required
                    />
                  )}
                </FormField>

                <div>
                  <label
                    htmlFor={`${rulePrefix}-label`}
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Sensitivity Label
                  </label>
                  <Select
                    id={`${rulePrefix}-label`}
                    value={rule.label}
                    onChange={(e) =>
                      updateRule(rule.key, {
                        label: e.target.value as ClassificationLabel,
                      })
                    }
                    className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
                    disabled={saving}
                  >
                    {SENSITIVITY_LABELS.map((label) => (
                      <option key={label} value={label}>
                        {formatClassificationLabel(label)}
                      </option>
                    ))}
                  </Select>
                </div>

                {(() => {
                  const presetFieldId = `${rulePrefix}-preset`;
                  const presetFieldError = fieldErrors[presetFieldId];
                  const selectedPresetId = rule.recommended_preset_id.trim();
                  const selectedPreset = selectedPresetId
                    ? presetById.get(selectedPresetId)
                    : undefined;
                  const isMissingPreset =
                    Boolean(selectedPresetId) &&
                    presetsLoaded &&
                    presetsError === null &&
                    !selectedPreset;
                  const hasUnresolvedPreset = Boolean(selectedPresetId) && !selectedPreset;
                  const isQuickCreateOpen =
                    Boolean(onCreatePreset) && quickCreateRuleKey === rule.key;
                  const paramSummary = selectedPreset
                    ? formatTransformParamsForDiff(selectedPreset.transform_params)
                    : [];

                  return (
                    <div className="min-w-0 rounded-lg border border-slate-200 bg-white p-3 space-y-2.5">
                      <label
                        htmlFor={presetFieldId}
                        className="block text-xs font-semibold text-slate-800"
                      >
                        Recommended Transform Preset
                      </label>
                      <div className="flex min-w-0 items-center gap-2">
                        <Select
                          ref={(node) => {
                            if (node) {
                              presetSelectRefs.current.set(rule.key, node);
                            } else {
                              presetSelectRefs.current.delete(rule.key);
                            }
                          }}
                          id={presetFieldId}
                          value={rule.recommended_preset_id}
                          invalid={Boolean(presetFieldError)}
                          aria-describedby={presetFieldError ? `${presetFieldId}-error` : undefined}
                          onChange={(e) =>
                            updateRule(
                              rule.key,
                              { recommended_preset_id: e.target.value },
                              presetFieldId,
                            )
                          }
                          className="min-w-0 flex-1 rounded-lg px-2.5 py-1.5 text-xs"
                          disabled={saving || creatingPreset}
                        >
                          <option value="">None (use sensitivity label default)</option>
                          {hasUnresolvedPreset && (
                            <option value={selectedPresetId}>
                              {isMissingPreset
                                ? `Unavailable preset (${selectedPresetId.slice(0, 8)}…)`
                                : `Saved preset (${selectedPresetId.slice(0, 8)}…)`}
                            </option>
                          )}
                          <TransformPresetOptions presets={availablePresets} />
                        </Select>
                        {onCreatePreset && (
                          <OutlinedButton
                            ref={(node) => {
                              if (node) {
                                quickCreateToggleRefs.current.set(rule.key, node);
                              } else {
                                quickCreateToggleRefs.current.delete(rule.key);
                              }
                            }}
                            type="button"
                            onClick={() => handleToggleQuickCreate(rule.key)}
                            disabled={saving || creatingPreset}
                            aria-expanded={isQuickCreateOpen}
                            aria-controls={
                              isQuickCreateOpen ? `${rulePrefix}-quick-create-panel` : undefined
                            }
                            size="sm"
                            className="shrink-0 whitespace-nowrap"
                          >
                            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                            New Preset
                          </OutlinedButton>
                        )}
                      </div>

                      <FieldError id={`${presetFieldId}-error`} error={presetFieldError} />

                      {presetsError && (
                        <div
                          role="alert"
                          data-testid={`rule-preset-error-${index}`}
                          className="flex items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-2 text-[11px] text-rose-900"
                        >
                          <div className="flex min-w-0 items-start gap-2">
                            <TriangleExclamationPoint
                              className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600"
                              aria-hidden="true"
                            />
                            <span className="min-w-0 leading-snug">
                              Could not load transform presets.
                              {selectedPresetId ? ' Your saved preset binding is preserved.' : ''}
                            </span>
                          </div>
                          {onRetryPresets && (
                            <OutlinedButton
                              type="button"
                              onClick={() => {
                                pendingPresetsRetryRuleKeyRef.current = rule.key;
                                onRetryPresets();
                              }}
                              pending={presetsFetching}
                              disabled={saving}
                              size="sm"
                              className="shrink-0"
                            >
                              <RefreshCw
                                className={`h-3 w-3 ${presetsFetching ? 'animate-spin' : ''}`}
                                aria-hidden="true"
                              />
                              {presetsFetching ? 'Retrying…' : 'Retry'}
                            </OutlinedButton>
                          )}
                        </div>
                      )}

                      {selectedPreset && (
                        <div
                          data-testid={`rule-preset-summary-${index}`}
                          className="flex items-start gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50/70 px-2.5 py-1.5 text-[11px] leading-snug text-emerald-900"
                        >
                          <Sparkles
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-700"
                            aria-hidden="true"
                          />
                          <span className="min-w-0 wrap-break-word">
                            <span className="font-semibold">
                              {formatColumnAction(selectedPreset.action)}
                            </span>
                            {selectedPreset.key_name && (
                              <>
                                {' · Key: '}
                                <span className="font-mono">{selectedPreset.key_name}</span>
                              </>
                            )}
                            {paramSummary.length > 0 && ` · ${paramSummary.join(', ')}`}
                            {' · Applied automatically in Privacy Hub'}
                          </span>
                        </div>
                      )}

                      {isMissingPreset && !presetFieldError && (
                        <div
                          role="alert"
                          className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900"
                        >
                          Previously bound preset is no longer available. Choose another preset or
                          clear the selection before saving.
                        </div>
                      )}

                      {isQuickCreateOpen && (
                        <div
                          id={`${rulePrefix}-quick-create-panel`}
                          data-testid={`rule-quick-create-preset-${index}`}
                          className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-2.5"
                        >
                          <div className="text-xs font-semibold text-slate-900">
                            Quick-Create Preset
                          </div>

                          <FormErrorSummary error={quickCreateDraft.submitError} />

                          <FormField
                            id={`${rulePrefix}-quick-preset-name`}
                            label="Preset Name"
                            labelClassName="block text-[11px] font-semibold text-slate-700"
                            error={quickCreateDraft.nameError}
                          >
                            {(controlProps) => (
                              <TextInput
                                {...controlProps}
                                type="text"
                                value={quickCreateDraft.name}
                                onChange={(e) =>
                                  setQuickCreateDraft((prev) => ({
                                    ...prev,
                                    name: e.target.value,
                                    nameError: null,
                                    submitError: null,
                                  }))
                                }
                                placeholder="e.g. Tokenize Clinical MRN"
                                className="mt-1 w-full rounded-lg px-2.5 py-1.5 text-xs"
                                disabled={creatingPreset}
                              />
                            )}
                          </FormField>

                          {(() => {
                            const showKeyField = actionSupportsKeyName(
                              quickCreateDraft.action,
                              quickCreateDraft.transform_params,
                            );
                            const actionHintId = `${rulePrefix}-quick-preset-action-hint`;
                            return (
                              <>
                                <div
                                  className={`grid gap-2 ${
                                    showKeyField ? 'grid-cols-2' : 'grid-cols-1'
                                  }`}
                                >
                                  <div>
                                    <label
                                      htmlFor={`${rulePrefix}-quick-preset-action`}
                                      className="block text-[11px] font-semibold text-slate-700"
                                    >
                                      Action
                                    </label>
                                    <Select
                                      id={`${rulePrefix}-quick-preset-action`}
                                      aria-describedby={actionHintId}
                                      value={quickCreateDraft.action}
                                      onChange={(e) => {
                                        const nextAction = e.target.value as ColumnAction;
                                        setQuickCreateDraft((prev) => {
                                          const nextParams = seedTransformParamsForAction(
                                            nextAction,
                                            prev.transform_params,
                                          );
                                          return {
                                            ...prev,
                                            action: nextAction,
                                            transform_params: nextParams,
                                            key_name: actionSupportsKeyName(nextAction, nextParams)
                                              ? prev.key_name
                                              : '',
                                            submitError: null,
                                          };
                                        });
                                      }}
                                      className="mt-1 w-full rounded-lg px-2.5 py-1.5 text-xs"
                                      disabled={creatingPreset}
                                    >
                                      {LEAF_COLUMN_ACTIONS.map((action) => (
                                        <option key={action} value={action}>
                                          {formatColumnAction(action)}
                                        </option>
                                      ))}
                                    </Select>
                                    <p
                                      id={actionHintId}
                                      className="mt-1 text-[11px] leading-snug text-slate-600"
                                    >
                                      Composite JSON, XML, and regex actions are authored in Policy
                                      Editor.
                                    </p>
                                  </div>

                                  {showKeyField && (
                                    <KeyReferenceField
                                      id={`${rulePrefix}-quick-preset-key`}
                                      label="Tokenization Key"
                                      emptyOptionLabel="None (use policy default)"
                                      placeholder="patient-token-key"
                                      value={quickCreateDraft.key_name}
                                      tokenizationKeys={tokenizationKeys}
                                      canReadKeys={canReadKeys}
                                      keysQueryStatus={keysQueryStatus}
                                      editable={!creatingPreset}
                                      compact
                                      onChange={(nextKey) =>
                                        setQuickCreateDraft((prev) => ({
                                          ...prev,
                                          key_name: nextKey ?? '',
                                          submitError: null,
                                        }))
                                      }
                                    />
                                  )}
                                </div>

                                {actionHasLeafParams(quickCreateDraft.action) && (
                                  <div className="border-t border-slate-200 pt-2.5 space-y-2">
                                    <div className="text-[11px] font-semibold text-slate-700">
                                      Transform parameters
                                    </div>
                                    <LeafTransformParamsEditor
                                      action={quickCreateDraft.action}
                                      params={quickCreateDraft.transform_params}
                                      editable={!creatingPreset}
                                      maxKeepLast={64}
                                      draftSourceKey={`quick-create:${rule.key}:${quickCreateDraft.action}`}
                                      compact
                                      onChange={(nextParams) =>
                                        setQuickCreateDraft((prev) => ({
                                          ...prev,
                                          transform_params: nextParams,
                                          key_name: actionSupportsKeyName(prev.action, nextParams)
                                            ? prev.key_name
                                            : '',
                                          submitError: null,
                                        }))
                                      }
                                      onIntegerKeyDraftErrorChange={setQuickCreateIntegerKeyError}
                                      flushRef={quickCreateFlushParamsRef}
                                    />
                                  </div>
                                )}
                              </>
                            );
                          })()}

                          <div className="flex items-center justify-end gap-2 pt-0.5">
                            <OutlinedButton
                              type="button"
                              onClick={() => handleCancelQuickCreate(rule.key)}
                              disabled={creatingPreset}
                              size="sm"
                            >
                              Cancel
                            </OutlinedButton>
                            <ActionButton
                              type="button"
                              onClick={() => void handleQuickCreateSave(rule.key)}
                              disabled={
                                getFindAndReplaceValidationError(
                                  quickCreateDraft.action,
                                  quickCreateDraft.transform_params,
                                ) !== null ||
                                (quickCreateDraft.action === 'integer_key' &&
                                  (quickCreateIntegerKeyError !== null ||
                                    getIntegerKeyValidationError(
                                      quickCreateDraft.action,
                                      quickCreateDraft.transform_params,
                                    ) !== null))
                              }
                              pending={creatingPreset}
                              pendingLabel="Creating…"
                              size="sm"
                            >
                              Save &amp; Bind
                            </ActionButton>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()}

                <div className="grid grid-cols-2 gap-3">
                  <FormField
                    id={`${rulePrefix}-base-score`}
                    label="Base Score (0–1)"
                    labelClassName="block text-xs font-semibold text-slate-700"
                    error={fieldErrors[`${rulePrefix}-base-score`]}
                  >
                    {(controlProps) => (
                      <TextInput
                        {...controlProps}
                        type="number"
                        min="0"
                        max="1"
                        step="0.01"
                        value={rule.base_score}
                        onChange={(e) =>
                          updateRule(
                            rule.key,
                            { base_score: e.target.value },
                            `${rulePrefix}-base-score`,
                          )
                        }
                        className="mt-1 w-full rounded-lg px-3 py-2 font-mono text-xs"
                        disabled={saving}
                        required
                      />
                    )}
                  </FormField>
                  <FormField
                    id={`${rulePrefix}-bonus`}
                    label="Type Match Bonus (0–0.5)"
                    labelClassName="block text-xs font-semibold text-slate-700"
                    error={fieldErrors[`${rulePrefix}-bonus`]}
                  >
                    {(controlProps) => (
                      <TextInput
                        {...controlProps}
                        type="number"
                        min="0"
                        max="0.5"
                        step="0.01"
                        value={rule.type_match_bonus}
                        onChange={(e) =>
                          updateRule(
                            rule.key,
                            { type_match_bonus: e.target.value },
                            `${rulePrefix}-bonus`,
                          )
                        }
                        className="mt-1 w-full rounded-lg px-3 py-2 font-mono text-xs"
                        disabled={saving}
                        required
                      />
                    )}
                  </FormField>
                </div>

                <div>
                  <span
                    id={`${rulePrefix}-preferred-types-label`}
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Preferred Column Types
                  </span>
                  <div
                    role="group"
                    aria-labelledby={`${rulePrefix}-preferred-types-label`}
                    className="mt-1.5 flex flex-wrap gap-1.5"
                  >
                    {COLUMN_TYPE_CLASSES.map((tc) => {
                      const active = rule.preferred_types.includes(tc);
                      return (
                        <button
                          key={tc}
                          type="button"
                          aria-pressed={active}
                          disabled={saving}
                          onClick={() => toggleRuleType(rule.key, 'preferred_types', tc)}
                          className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                            active
                              ? 'bg-indigo-600 text-white'
                              : 'border border-outline bg-white text-slate-700 hover:bg-slate-100'
                          }`}
                        >
                          {tc}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <span
                    id={`${rulePrefix}-required-types-label`}
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Required Column Types (optional)
                  </span>
                  <div
                    role="group"
                    aria-labelledby={`${rulePrefix}-required-types-label`}
                    className="mt-1.5 flex flex-wrap gap-1.5"
                  >
                    {COLUMN_TYPE_CLASSES.map((tc) => {
                      const active = rule.required_types.includes(tc);
                      return (
                        <button
                          key={tc}
                          type="button"
                          aria-pressed={active}
                          disabled={saving}
                          onClick={() => toggleRuleType(rule.key, 'required_types', tc)}
                          className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                            active
                              ? 'bg-slate-900 text-white'
                              : 'border border-outline bg-white text-slate-700 hover:bg-slate-100'
                          }`}
                        >
                          {tc}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <label
                    htmlFor={`${rulePrefix}-desc`}
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Rule Description
                  </label>
                  <TextInput
                    id={`${rulePrefix}-desc`}
                    type="text"
                    value={rule.description}
                    onChange={(e) => updateRule(rule.key, { description: e.target.value })}
                    placeholder="External member medical record number"
                    className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
                    disabled={saving}
                  />
                </div>
              </fieldset>
            );
          })}
        </div>
      </div>
    </SlideOverDrawer>
  );
}
