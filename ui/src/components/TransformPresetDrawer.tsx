import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type RefObject,
  type SubmitEvent,
} from 'react';
import { AlertTriangle, BookmarkPlus, Pencil, Trash2, X } from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  previewPolicyColumns,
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
  PolicyColumnRule,
  PolicyEnvironment,
  PolicyPreviewRequest,
  PolicyPreviewResponse,
  PolicyTableRule,
  TransformParams,
  TransformPresetRecord,
} from '../api/types';
import { useSession } from '../context/SessionContext';
import { POLICY_COLUMN_ACTIONS } from '../lib/policyJson';
import {
  actionSupportsKeyName,
  FAKE_KINDS,
  formatFakeKind,
  sanitizeTransformParamsForAction,
  SIMPLE_CAST_TYPES,
} from '../lib/transformParams';
import { ActionButton, Checkbox, OutlinedButton, Select, TextInput } from './FormControls';
import { LoadingStatus } from './LiveStatusRegion';
import { ModalDialog } from './ModalDialog';
import { ClassificationBadge } from './StatusBadge';

const PREVIEW_DEBOUNCE_MS = 250;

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

interface PreviewFetchState {
  key: string | null;
  data: PolicyPreviewResponse | null;
  error: unknown;
}

type GeneralizeModeKey = '' | 'zip3_safe_harbor' | 'year_only' | 'bucket';

type CastTypeKey = '' | (typeof SIMPLE_CAST_TYPES)[number] | 'decimal' | 'fixed_size_binary';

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
  const savePresetButtonRef = useRef<HTMLButtonElement | null>(null);
  const editPresetButtonRef = useRef<HTMLButtonElement | null>(null);
  const presetSelectId = useId();
  const actionSelectId = useId();
  const keyInputId = useId();

  const { hasPermission } = useSession();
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

  const [fetchState, setFetchState] = useState<PreviewFetchState>({
    key: null,
    data: null,
    error: null,
  });

  const builtInPresets = useMemo(() => presets.filter((p) => p.built_in), [presets]);
  const customPresets = useMemo(() => presets.filter((p) => !p.built_in), [presets]);

  const activePreset = useMemo(
    () =>
      columnRule.preset_id ? (presets.find((p) => p.id === columnRule.preset_id) ?? null) : null,
    [columnRule.preset_id, presets],
  );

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

  const requestPayload: PolicyPreviewRequest = useMemo(
    () => ({
      table_rule: {
        schema_name: tableRule.schema_name,
        table_name: tableRule.table_name,
        entity_type: tableRule.entity_type ?? null,
        entity_key_column: tableRule.entity_key_column ?? null,
        columns: [columnRule],
        rows: tableRule.rows ?? [],
      },
      snapshot_id: snapshotId,
      column: columnRule.column,
      use_unmasked: false,
      reason: null,
    }),
    [
      tableRule.schema_name,
      tableRule.table_name,
      tableRule.entity_type,
      tableRule.entity_key_column,
      tableRule.rows,
      columnRule,
      snapshotId,
    ],
  );

  const requestKey = useMemo(
    () => JSON.stringify({ policyId, requestPayload }),
    [policyId, requestPayload],
  );

  useEffect(() => {
    if (!canPreview) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void previewPolicyColumns(policyId, requestPayload, controller.signal)
        .then((response) => {
          if (controller.signal.aborted) return;
          setFetchState({ key: requestKey, data: response, error: null });
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          setFetchState({ key: requestKey, data: null, error: err });
        });
    }, PREVIEW_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [canPreview, policyId, requestPayload, requestKey]);

  const isPreviewLoading = canPreview && fetchState.key !== requestKey;
  const previewColumnResult =
    fetchState.data?.columns.find((c) => c.column === columnRule.column) ??
    fetchState.data?.columns[0] ??
    null;
  const previewStatusMessage = fetchState.error
    ? ''
    : isPreviewLoading
      ? 'Updating live preview…'
      : previewColumnResult
        ? `Live preview updated: ${previewColumnResult.samples.length} ${previewColumnResult.samples.length === 1 ? 'sample' : 'samples'} shown.`
        : '';

  const params = columnRule.transform_params ?? null;
  const isLowerEnvPhiDirect =
    environment === 'lower-env' &&
    (columnRule.classification === 'phi.direct' ||
      columnRule.classification === 'free_text_possible_phi');
  const maxKeepLast = isLowerEnvPhiDirect ? 4 : 8;

  const updateParams = (nextParams: TransformParams | null) => {
    const cleaned = sanitizeTransformParamsForAction(columnRule.action, nextParams);
    onUpdateColumn({ transform_params: cleaned, preset_id: null });
  };

  const handlePresetChange = (presetId: string) => {
    setPresetError(null);
    setPresetFormMode(null);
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
    const nextParams = sanitizeTransformParamsForAction(nextAction, columnRule.transform_params);
    onUpdateColumn({
      action: nextAction,
      key_name: actionSupportsKeyName(nextAction) ? (columnRule.key_name ?? null) : null,
      transform_params: nextParams,
      preset_id: null,
    });
  };

  const openSavePresetForm = () => {
    setPresetName('');
    setPresetDescription('');
    setPresetError(null);
    setPresetFormMode('create');
  };

  const openEditPresetForm = () => {
    if (!activePreset || activePreset.built_in) return;
    setPresetName(activePreset.name);
    setPresetDescription(activePreset.description);
    setPresetError(null);
    setPresetFormMode('edit');
  };

  const handlePresetFormSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedName = presetName.trim();
    if (!trimmedName) {
      setPresetError('Enter a preset name.');
      return;
    }
    setPresetError(null);
    const cleanedParams = sanitizeTransformParamsForAction(
      columnRule.action,
      columnRule.transform_params,
    );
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
      setPresetFormMode(null);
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
    } catch (err: unknown) {
      setPresetError(errorMessage(err));
    }
  };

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

  return (
    <ModalDialog
      open
      onClose={onClose}
      labelledBy={titleId}
      initialFocusRef={closeButtonRef}
      returnFocusRef={returnFocusRef}
      preventClose={Boolean(presetFormMode)}
      backdropClassName="fixed inset-0 z-50 flex justify-end bg-slate-900/25"
      className="flex h-full w-full max-w-[360px] flex-col border-l border-slate-200 bg-white shadow-2xl"
    >
      <div data-testid="transform-preset-drawer" className="flex min-h-0 flex-1 flex-col">
        {/* Header */}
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

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {/* Workspace Preset */}
          <div className="space-y-1.5">
            <label htmlFor={presetSelectId} className="block text-xs font-medium text-slate-700">
              Workspace preset
            </label>
            <div className="flex items-center gap-2">
              <Select
                id={presetSelectId}
                aria-label="Workspace preset"
                disabled={!editable}
                value={columnRule.preset_id ?? ''}
                onChange={(e) => handlePresetChange(e.target.value)}
                className="flex-1 min-w-0 rounded-md px-2.5 py-1.5 text-xs"
              >
                <option value="">Custom / no preset</option>
                {builtInPresets.length > 0 && (
                  <optgroup label="Built-in presets">
                    {builtInPresets.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </optgroup>
                )}
                {customPresets.length > 0 && (
                  <optgroup label="Custom presets">
                    {customPresets.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </optgroup>
                )}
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
              <div className="flex items-center justify-between gap-2 pt-0.5 text-[11px] text-slate-600">
                <span className="truncate" title={activePreset.description}>
                  {activePreset.built_in ? 'Built-in preset' : 'Custom preset'}
                  {activePreset.description ? ` · ${activePreset.description}` : ''}
                </span>
                {canAuthor && editable && !activePreset.built_in && (
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      ref={editPresetButtonRef}
                      type="button"
                      aria-label={`Edit preset ${activePreset.name}`}
                      onClick={openEditPresetForm}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-indigo-700 hover:bg-indigo-50"
                    >
                      <Pencil className="h-3 w-3" aria-hidden="true" />
                      Edit
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete preset ${activePreset.name}`}
                      disabled={deletePreset.isPending}
                      onClick={() => void handleDeleteActivePreset()}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                    >
                      <Trash2 className="h-3 w-3" aria-hidden="true" />
                      Delete
                    </button>
                  </div>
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
                      aria-label="Preset name"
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
                      aria-label="Preset description"
                      value={presetDescription}
                      onChange={(e) => setPresetDescription(e.target.value)}
                      placeholder="Short governance note"
                      className="mt-0.5 w-full rounded-md px-2 py-1 text-xs"
                    />
                  </label>
                </div>
                {presetError && (
                  <p role="alert" className="text-xs text-rose-700">
                    {presetError}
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
                    disabled={createPreset.isPending || updatePreset.isPending}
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
              aria-label="Transform action"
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
                  aria-label="Transform key name"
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
                      <option value={columnRule.key_name}>
                        {columnRule.key_name} (unregistered)
                      </option>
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
                  aria-label="Transform key name"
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
          {columnRule.action === 'redact' && (
            <div className="space-y-3">
              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-700">
                  Mask character
                  <TextInput
                    aria-label="Mask character"
                    disabled={!editable}
                    maxLength={1}
                    value={params?.mask_char ?? ''}
                    onChange={(e) =>
                      updateParams({
                        ...params,
                        mask_char: e.target.value || undefined,
                      })
                    }
                    placeholder="*"
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
                  />
                </label>
                <p className="text-[11px] text-slate-500">Single non-whitespace character</p>
              </div>
              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-700">
                  Keep last characters
                  <TextInput
                    aria-label="Keep last characters"
                    disabled={!editable}
                    type="number"
                    min={0}
                    max={maxKeepLast}
                    placeholder="4"
                    value={params?.keep_last ?? ''}
                    onChange={(e) => {
                      const parsed = Number.parseInt(e.target.value, 10);
                      updateParams({
                        ...params,
                        keep_last: Number.isNaN(parsed) ? undefined : parsed,
                      });
                    }}
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
                  />
                </label>
                <p className="text-[11px] text-slate-500">
                  {isLowerEnvPhiDirect
                    ? '0–4 characters allowed for PHI in lower-env'
                    : '0–8 trailing characters preserved'}
                </p>
              </div>
            </div>
          )}

          {columnRule.action === 'tokenize' && (
            <label className="flex items-start gap-2 pt-1 cursor-pointer">
              <Checkbox
                aria-label="Format-preserving tokenization"
                disabled={!editable}
                checked={Boolean(params?.format_preserving)}
                onChange={(e) =>
                  updateParams({
                    format_preserving: e.target.checked,
                  })
                }
                className="mt-0.5"
              />
              <span className="text-xs text-slate-700 leading-snug">
                Format-preserving (Feistel FPE)
              </span>
            </label>
          )}

          {columnRule.action === 'fake' && (
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-slate-700">
                Synthetic kind
                <Select
                  aria-label="Synthetic kind"
                  disabled={!editable}
                  value={params?.kind ?? ''}
                  onChange={(e) =>
                    updateParams(e.target.value ? { kind: e.target.value as FakeKind } : null)
                  }
                  className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
                >
                  <option value="">Auto (infer from column)</option>
                  {FAKE_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {formatFakeKind(k)}
                    </option>
                  ))}
                </Select>
              </label>
            </div>
          )}

          {columnRule.action === 'date_shift' && (
            <div className="space-y-3">
              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-700">
                  Max shift days
                  <TextInput
                    aria-label="Max shift days"
                    disabled={!editable}
                    type="number"
                    min={1}
                    placeholder="180"
                    value={params?.max_days ?? ''}
                    onChange={(e) => {
                      const parsed = Number.parseInt(e.target.value, 10);
                      updateParams({
                        ...params,
                        max_days: Number.isNaN(parsed) ? undefined : parsed,
                      });
                    }}
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
                  />
                </label>
                <p className="text-[11px] text-slate-500">Must be at least 1 day</p>
              </div>
              <label className="flex items-start gap-2 pt-0.5 cursor-pointer">
                <Checkbox
                  aria-label="Generalize age over 89"
                  disabled={!editable}
                  checked={Boolean(params?.generalize_over_89)}
                  onChange={(e) =>
                    updateParams({
                      ...params,
                      generalize_over_89: e.target.checked,
                    })
                  }
                  className="mt-0.5"
                />
                <span className="text-xs text-slate-700 leading-snug">
                  Generalize age &gt; 89 (HIPAA Safe Harbor)
                </span>
              </label>
            </div>
          )}

          {columnRule.action === 'generalize' && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-slate-700">
                  Generalization mode
                  <Select
                    aria-label="Generalization mode"
                    disabled={!editable}
                    value={gModeKey}
                    onChange={(e) => {
                      const val = e.target.value as GeneralizeModeKey;
                      if (!val) {
                        updateParams(null);
                      } else if (val === 'bucket') {
                        updateParams({ mode: { bucket: currentBucketWidth } });
                      } else {
                        updateParams({ mode: val });
                      }
                    }}
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
                  >
                    <option value="">Auto (infer from column)</option>
                    <option value="zip3_safe_harbor">ZIP3 Safe Harbor</option>
                    <option value="year_only">Year only</option>
                    <option value="bucket">Numeric bucket</option>
                  </Select>
                </label>
              </div>
              {gModeKey === 'bucket' && (
                <div className="space-y-1">
                  <label className="block text-xs font-medium text-slate-700">
                    Bucket width
                    <TextInput
                      aria-label="Bucket width"
                      disabled={!editable}
                      type="number"
                      min={2}
                      value={currentBucketWidth}
                      onChange={(e) => {
                        const parsed = Number.parseInt(e.target.value, 10);
                        updateParams({
                          mode: { bucket: Number.isNaN(parsed) ? 2 : parsed },
                        });
                      }}
                      className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
                    />
                  </label>
                  <p className="text-[11px] text-slate-500">Must be at least 2</p>
                </div>
              )}
            </div>
          )}

          {columnRule.action === 'cast' && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-slate-700">
                  Target logical type
                  <Select
                    aria-label="Target logical type"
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
                      aria-label="Decimal precision"
                      disabled={!editable}
                      type="number"
                      min={1}
                      max={38}
                      value={currentDecimal.precision}
                      onChange={(e) => {
                        const parsed = Number.parseInt(e.target.value, 10);
                        updateParams({
                          target_type: {
                            decimal: {
                              precision: Number.isNaN(parsed) ? 18 : parsed,
                              scale: currentDecimal.scale,
                            },
                          },
                        });
                      }}
                      className="mt-1 w-full rounded-md px-2 py-1 text-xs"
                    />
                  </label>
                  <label className="block text-xs font-medium text-slate-700">
                    Scale
                    <TextInput
                      aria-label="Decimal scale"
                      disabled={!editable}
                      type="number"
                      min={0}
                      max={currentDecimal.precision}
                      value={currentDecimal.scale}
                      onChange={(e) => {
                        const parsed = Number.parseInt(e.target.value, 10);
                        updateParams({
                          target_type: {
                            decimal: {
                              precision: currentDecimal.precision,
                              scale: Number.isNaN(parsed) ? 0 : parsed,
                            },
                          },
                        });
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
                    aria-label="Fixed-size binary byte length"
                    disabled={!editable}
                    type="number"
                    min={1}
                    value={currentFixedLen}
                    onChange={(e) => {
                      const parsed = Number.parseInt(e.target.value, 10);
                      updateParams({
                        target_type: {
                          fixed_size_binary: Number.isNaN(parsed) ? 16 : parsed,
                        },
                      });
                    }}
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
                  />
                </label>
              )}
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
        </div>

        {/* Live Preview Card */}
        {canPreview && (
          <div
            data-testid="transform-preset-live-preview"
            className="border-t border-slate-200 bg-slate-50 px-5 py-4"
          >
            <div className="rounded-lg border border-slate-200 bg-white p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-600">
                  Live preview
                </span>
                <div className="flex items-center gap-1.5">
                  <span
                    role="status"
                    aria-live="polite"
                    aria-atomic="true"
                    data-testid="transform-preset-preview-status"
                    className="sr-only"
                  >
                    {previewStatusMessage}
                  </span>
                  <span
                    className={`h-2 w-2 rounded-full ${
                      isPreviewLoading
                        ? 'bg-amber-400 animate-pulse'
                        : fetchState.error
                          ? 'bg-rose-500'
                          : 'bg-emerald-500'
                    }`}
                    aria-hidden="true"
                  />
                </div>
              </div>

              {fetchState.error ? (
                <p role="alert" className="text-xs text-rose-700">
                  {errorMessage(fetchState.error)}
                </p>
              ) : previewColumnResult ? (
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
                    <div className="mt-2 flex items-start gap-1.5 rounded-md border border-amber-200 bg-amber-50 px-2 py-1.5 text-[11px] text-amber-900">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
                      <span>{previewColumnResult.warnings[0]}</span>
                    </div>
                  )}
                </div>
              ) : (
                <LoadingStatus as="p" className="text-xs text-slate-500">
                  Loading sample preview…
                </LoadingStatus>
              )}
            </div>
          </div>
        )}
      </div>
    </ModalDialog>
  );
}
