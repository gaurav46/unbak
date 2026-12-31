import { memo, useCallback, useId, useMemo, useRef, useState, type RefObject } from 'react';
import {
  CircleMinus,
  CirclePlus,
  Info,
  LoaderCircle,
  Lock,
  RefreshCw,
  ShieldCheck,
  TriangleExclamationPoint,
  X,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  useApplySchemaChangesToDraft,
  usePolicyInheritance,
  usePreviewSchemaChangesForDraft,
} from '../api/hooks';
import type {
  ApplyDriftColumnOverride,
  ApplySchemaChangesToDraftResponse,
  ClassificationLabel,
  ColumnAction,
  DriftPreviewRow,
  Policy,
  PolicyEnvironment,
  SchemaChange,
  SecretRef,
} from '../api/types';
import { useOptionalSession } from '../context/SessionContext';
import {
  formatChangeKindLabel,
  formatClassificationLabel,
  formatColumnAction,
} from '../lib/presentation';
import {
  actionRequiresKeyName,
  actionSupportsKeyName,
  getIntegerKeyNativeRange,
} from '../lib/transformParams';
import {
  buildPolicyInheritanceOriginMap,
  formatSkippedLockedColumnsPhrase,
  getInheritanceEditReadiness,
  getTableExcludeLockReason,
  isColumnLockedByParent,
  isInheritanceEditBlocked,
  isTableLockedByParent,
} from '../lib/policyInheritanceGuards';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { useTokenizationKeyPicker } from '../lib/useTokenizationKeyPicker';
import { ActionButton, FormField, OutlinedButton, Select, Heading } from './FormControls';
import { KeyReferenceField } from './LeafTransformParamsEditor';
import { LiveStatusRegion, LoadingStatus } from './LiveStatusRegion';
import type { PickerQueryStatus } from './PickerQueryState';
import { SlideOverDrawer } from './SlideOverDrawer';
import { VirtualizedList } from './VirtualizedList';

const DRIFT_TRANSFORM_ACTIONS: readonly ColumnAction[] = [
  'drop',
  'redact',
  'tokenize',
  'character_substitution',
  'integer_key',
  'fake',
  'date_shift',
  'generalize',
  'cast',
  'categorical',
  'continuous',
  'event_timestamps',
  'null',
  'keep',
];

const NATIVE_SQL_INTEGER_TYPE_ALIASES: ReadonlyMap<string, string> = new Map([
  ['tinyint', 'UInt8'],
  ['smallint', 'Int16'],
  ['int2', 'Int16'],
  ['smallserial', 'Int16'],
  ['int', 'Int32'],
  ['integer', 'Int32'],
  ['int4', 'Int32'],
  ['mediumint', 'Int32'],
  ['serial', 'Int32'],
  ['serial4', 'Int32'],
  ['bigint', 'Int64'],
  ['int8', 'Int64'],
  ['bigserial', 'Int64'],
  ['serial8', 'Int64'],
]);

function normalizeDriftIntegerTypeHint(typeHint: string | null | undefined): string | null {
  if (!typeHint) return null;
  const trimmed = typeHint.trim().toLowerCase();
  if (!trimmed) return null;
  const baseToken = trimmed.replace(/\([^)]*\)/g, '').split(/\s+/)[0] ?? '';
  if (!baseToken) return null;
  if (trimmed.includes('unsigned') && baseToken !== 'tinyint') {
    return typeHint;
  }
  return NATIVE_SQL_INTEGER_TYPE_ALIASES.get(baseToken) ?? typeHint;
}

function isSensitiveLabel(label: ClassificationLabel | null): boolean {
  return label !== null && label !== 'public';
}

function formatActionOptionLabel(action: ColumnAction): string {
  if (action === 'drop') return 'Drop (exclude)';
  if (action === 'keep') return 'Keep (pass-through)';
  return formatColumnAction(action);
}

const PREVIEW_ROW_ESTIMATE_PX = 80;
const PREVIEW_ROW_KEY_PICKER_ESTIMATE_PX = 168;
const PREVIEW_LIST_OVERSCAN = 6;
const PREVIEW_LIST_INITIAL_RECT = { width: 400, height: 360 } as const;

interface ConsolidatedDriftPreviewRow extends DriftPreviewRow {
  kinds: DriftPreviewRow['change_kind'][];
}

function previewRowKey(row: DriftPreviewRow): string {
  return row.column_name
    ? `${row.schema_name}.${row.table_name}.${row.column_name}`
    : `${row.schema_name}.${row.table_name}`;
}

function getPreviewRowKey(row: DriftPreviewRow): string {
  return row.column_name !== null
    ? `col:${row.schema_name}\0${row.table_name}\0${row.column_name}`
    : `tbl:${row.schema_name}\0${row.table_name}`;
}

function unionForbiddenActions(
  a: readonly ColumnAction[],
  b: readonly ColumnAction[],
): ColumnAction[] {
  const merged = new Set<ColumnAction>(a);
  for (const action of b) {
    merged.add(action);
  }
  return Array.from(merged);
}

function mergeDriftPreviewRow(
  existing: ConsolidatedDriftPreviewRow,
  incoming: DriftPreviewRow,
): ConsolidatedDriftPreviewRow {
  const kinds = existing.kinds.includes(incoming.change_kind)
    ? existing.kinds
    : [...existing.kinds, incoming.change_kind];

  const isColumnRemoval =
    existing.change_kind === 'column_removed' || incoming.change_kind === 'column_removed';
  const isTableRemoval =
    existing.change_kind === 'table_removed' || incoming.change_kind === 'table_removed';
  if (isColumnRemoval || isTableRemoval) {
    return {
      ...existing,
      change_kind: isColumnRemoval ? 'column_removed' : 'table_removed',
      kinds,
      type_hint: existing.type_hint ?? incoming.type_hint,
      classification: existing.classification ?? incoming.classification,
      existing_rule: existing.existing_rule ?? incoming.existing_rule,
      default_action: null,
      forbidden_actions: [],
      editable: false,
    };
  }

  const forbidden_actions = unionForbiddenActions(
    existing.forbidden_actions,
    incoming.forbidden_actions,
  );
  const existingIsAddition =
    existing.change_kind === 'column_added' || existing.change_kind === 'table_added';
  const incomingIsAddition =
    incoming.change_kind === 'column_added' || incoming.change_kind === 'table_added';
  if (incomingIsAddition && !existingIsAddition) {
    return {
      ...existing,
      change_kind: incoming.change_kind,
      kinds,
      type_hint: existing.type_hint ?? incoming.type_hint,
      classification: existing.classification ?? incoming.classification,
      existing_rule: existing.existing_rule ?? incoming.existing_rule,
      default_action: incoming.default_action ?? existing.default_action,
      forbidden_actions,
      editable: incoming.editable || existing.editable,
    };
  }

  return {
    ...existing,
    kinds,
    type_hint: existing.type_hint ?? incoming.type_hint,
    classification: existing.classification ?? incoming.classification,
    existing_rule: existing.existing_rule ?? incoming.existing_rule,
    default_action: existing.default_action ?? incoming.default_action,
    forbidden_actions,
    editable: existing.editable || incoming.editable,
  };
}

function getPreviewRowItemClassName(
  _row: ConsolidatedDriftPreviewRow,
  index: number,
): string | undefined {
  return index > 0 ? 'border-t border-slate-200' : undefined;
}

interface ApplyDriftPreviewRowProps {
  row: ConsolidatedDriftPreviewRow;
  rowKey: string;
  currentValue: ColumnAction;
  currentKeyName: string | null;
  tokenizationKeys: readonly SecretRef[];
  canReadKeys: boolean;
  keysQueryStatus?: PickerQueryStatus;
  environment: PolicyEnvironment;
  disabled: boolean;
  isParentLocked: boolean;
  parentLockReason?: string;
  onActionChange: (rowKey: string, action: ColumnAction) => void;
  onKeyNameChange: (rowKey: string, nextKey: string | null) => void;
}

const ApplyDriftPreviewRow = memo(function ApplyDriftPreviewRow({
  row,
  rowKey,
  currentValue,
  currentKeyName,
  tokenizationKeys,
  canReadKeys,
  keysQueryStatus,
  environment,
  disabled,
  isParentLocked,
  parentLockReason,
  onActionChange,
  onKeyNameChange,
}: ApplyDriftPreviewRowProps) {
  const actionSelectId = useId();
  const isRemoval = row.change_kind === 'column_removed' || row.change_kind === 'table_removed';
  const isAddition = row.change_kind === 'column_added' || row.change_kind === 'table_added';
  const identifier = row.column_name
    ? `${row.schema_name}.${row.table_name}.${row.column_name}`
    : `${row.schema_name}.${row.table_name}`;
  const labelText = isAddition ? 'Default transform' : 'Transform action';
  const supportsIntegerKey =
    getIntegerKeyNativeRange(normalizeDriftIntegerTypeHint(row.type_hint)) !== null;
  const availableActions = supportsIntegerKey
    ? DRIFT_TRANSFORM_ACTIONS
    : DRIFT_TRANSFORM_ACTIONS.filter((action) => action !== 'integer_key');
  const selectOptions =
    row.default_action && !availableActions.includes(row.default_action)
      ? [row.default_action, ...availableActions]
      : availableActions;
  const forbiddenSet = new Set<ColumnAction>(row.forbidden_actions);
  const requiresKey = row.editable && !isParentLocked && actionRequiresKeyName(currentValue);
  const missingKeyError =
    requiresKey && !currentKeyName?.trim()
      ? `Select a tokenization key for ${formatColumnAction(currentValue)}.`
      : null;

  return (
    <div
      data-testid={`apply-drift-row-${row.column_name ?? row.table_name}`}
      className="px-3.5 py-3 space-y-2 bg-white"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex items-start gap-1.5">
          {isRemoval ? (
            <CircleMinus className="mt-0.5 h-3.5 w-3.5 text-rose-600 shrink-0" aria-hidden="true" />
          ) : isAddition ? (
            <CirclePlus
              className="mt-0.5 h-3.5 w-3.5 text-emerald-700 shrink-0"
              aria-hidden="true"
            />
          ) : (
            <RefreshCw className="mt-0.5 h-3.5 w-3.5 text-amber-700 shrink-0" aria-hidden="true" />
          )}
          <div className="min-w-0 space-y-1.5">
            <div className="min-w-0 flex items-center gap-1.5">
              <span className="font-mono text-xs font-medium text-slate-900 truncate">
                {identifier}
              </span>
              {row.type_hint && (
                <span className="font-mono text-[11px] text-slate-600 shrink-0">
                  ({row.type_hint})
                </span>
              )}
            </div>
            {row.kinds.length > 1 && (
              <div
                data-testid={`apply-drift-row-kinds-${row.column_name ?? row.table_name}`}
                className="flex flex-wrap items-center gap-1.5"
              >
                {row.kinds.map((kind) => (
                  <span
                    key={kind}
                    className="inline-flex items-center rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[11px] font-medium text-slate-700"
                  >
                    {formatChangeKindLabel(kind)}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>

        {isParentLocked ? (
          <span
            data-testid={`apply-drift-locked-badge-${row.column_name ?? row.table_name}`}
            className="inline-flex items-center gap-1 rounded-md border border-indigo-300 bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-900 shrink-0"
          >
            <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>Locked by parent</span>
          </span>
        ) : isRemoval ? (
          <span className="inline-flex items-center rounded-md border border-rose-300 bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-800 shrink-0">
            {row.change_kind === 'table_removed' ? 'Remove table' : 'Remove rule'}
          </span>
        ) : isSensitiveLabel(row.classification) ? (
          <span className="inline-flex items-center rounded-md border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-900 shrink-0">
            {formatClassificationLabel(row.classification)}
          </span>
        ) : (
          <span className="inline-flex items-center rounded-md border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700 shrink-0">
            {formatClassificationLabel(row.classification)}
          </span>
        )}
      </div>

      {isParentLocked && isRemoval ? (
        <p className="pl-5 text-xs text-indigo-900">
          {parentLockReason ??
            'Locked by parent policy — skipped when staging this draft so mandatory parent rules remain intact.'}
        </p>
      ) : isRemoval ? (
        <p className="pl-5 text-xs text-slate-600">
          {row.change_kind === 'table_removed'
            ? 'Removes stale table rule from the staged draft policy.'
            : row.existing_rule
              ? `Removes stale column rule (currently ${formatColumnAction(row.existing_rule.action)}).`
              : 'Removes stale column rule from the staged draft policy.'}
        </p>
      ) : row.editable ? (
        <div className="space-y-2">
          <FormField
            id={actionSelectId}
            layout="row"
            className="space-y-1.5 pl-5"
            label={labelText}
            hint={
              isParentLocked
                ? (parentLockReason ??
                  'Locked by parent policy — mandatory parent rule cannot be overridden.')
                : row.forbidden_actions.length > 0
                  ? `Blocked in lower-env: ${row.forbidden_actions.map(formatColumnAction).join(', ')}`
                  : environment === 'lower-env' && isSensitiveLabel(row.classification)
                    ? 'All transforms allowed in lower-env'
                    : undefined
            }
            hintTestId={`apply-drift-blocked-note-${row.column_name ?? row.table_name}`}
          >
            {(controlProps) => (
              <Select
                {...controlProps}
                aria-label={`${labelText} for ${identifier}`}
                value={currentValue}
                disabled={disabled || isParentLocked}
                onChange={(e) => {
                  if (!isParentLocked) onActionChange(rowKey, e.target.value as ColumnAction);
                }}
                className="rounded-md px-2 py-1 text-xs font-medium"
              >
                {selectOptions.map((action) => (
                  <option key={action} value={action} disabled={forbiddenSet.has(action)}>
                    {formatActionOptionLabel(action)}
                  </option>
                ))}
              </Select>
            )}
          </FormField>
          {requiresKey && (
            <div className="pl-5">
              <KeyReferenceField
                testId={`apply-drift-key-input-${row.column_name ?? row.table_name}`}
                label={`Key name for ${identifier}`}
                emptyOptionLabel="Select key…"
                placeholder="patient-token-key"
                value={currentKeyName}
                tokenizationKeys={tokenizationKeys}
                canReadKeys={canReadKeys}
                keysQueryStatus={keysQueryStatus}
                editable={!disabled && !isParentLocked}
                compact
                required
                error={missingKeyError}
                onChange={(nextKey) => onKeyNameChange(rowKey, nextKey)}
              />
            </div>
          )}
        </div>
      ) : (
        <p className="pl-5 text-xs text-slate-600">
          {isParentLocked
            ? (parentLockReason ?? 'Locked by parent policy — preserved unchanged in staged draft.')
            : 'Preserves existing policy rule in the staged draft.'}
        </p>
      )}
    </div>
  );
});

export interface ApplyDriftToDraftDrawerProps {
  open: boolean;
  openKey: number;
  changes: readonly SchemaChange[];
  candidatePolicies: readonly Policy[];
  defaultPolicyId: string | null;
  policiesQueryState?: 'loading' | 'error' | 'ready';
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onStaged: (result: ApplySchemaChangesToDraftResponse, firstTableKey: string | undefined) => void;
}

type DriftPreviewStatus = 'loading' | 'error' | 'ready';

function ApplyDriftUnavailableDrawer({
  returnFocusRef,
  onClose,
}: Pick<ApplyDriftToDraftDrawerProps, 'returnFocusRef' | 'onClose'>) {
  const titleId = useId();
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  return (
    <SlideOverDrawer
      open
      onClose={onClose}
      labelledBy={titleId}
      initialFocusRef={closeBtnRef}
      returnFocusRef={returnFocusRef}
      widthClassName="max-w-[440px]"
      bodyClassName="px-5 py-4 space-y-4"
      header={
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="min-w-0">
            <Heading level="drawer" id={titleId}>
              Apply Drift to Draft Policy
            </Heading>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            aria-label="Close drawer"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 transition-colors cursor-pointer"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      }
      footer={
        <div className="flex items-center justify-end gap-3 border-t border-slate-200 bg-slate-50 px-5 py-3">
          <OutlinedButton tone="neutral" onClick={onClose}>
            Close
          </OutlinedButton>
        </div>
      }
    >
      <div
        role="alert"
        data-testid="apply-drift-no-policy-fallback"
        className="rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-3 text-xs text-amber-900 space-y-1.5"
      >
        <div className="flex items-start gap-2">
          <TriangleExclamationPoint
            className="h-4 w-4 text-amber-700 shrink-0 mt-0.5"
            aria-hidden="true"
          />
          <div className="min-w-0 space-y-1">
            <p className="font-semibold text-amber-900">No eligible target policy available</p>
            <p className="text-amber-800">
              No active policy with an existing version is available for the selected schema
              changes. Close this drawer and create or restore an active policy before staging drift
              changes.
            </p>
          </div>
        </div>
      </div>
    </SlideOverDrawer>
  );
}

export function ApplyDriftToDraftDrawer({
  open,
  openKey,
  changes,
  candidatePolicies,
  defaultPolicyId,
  policiesQueryState = 'ready',
  returnFocusRef,
  onClose,
  onStaged,
}: ApplyDriftToDraftDrawerProps) {
  if (!open || changes.length === 0) return null;

  if (candidatePolicies.length === 0) {
    return <ApplyDriftUnavailableDrawer returnFocusRef={returnFocusRef} onClose={onClose} />;
  }

  return (
    <ApplyDriftToDraftDrawerContent
      key={`${defaultPolicyId ?? candidatePolicies[0]!.id}:${openKey}`}
      changes={changes}
      candidatePolicies={candidatePolicies}
      defaultPolicyId={defaultPolicyId}
      policiesQueryState={policiesQueryState}
      returnFocusRef={returnFocusRef}
      onClose={onClose}
      onStaged={onStaged}
    />
  );
}

function ApplyDriftToDraftDrawerContent({
  changes,
  candidatePolicies,
  defaultPolicyId,
  policiesQueryState = 'ready',
  returnFocusRef,
  onClose,
  onStaged,
}: Omit<ApplyDriftToDraftDrawerProps, 'open' | 'openKey'>) {
  const titleId = useId();
  const policySelectId = useId();
  const selectedChangesHeadingId = useId();
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  const session = useOptionalSession();
  const canReadKeys = session ? session.hasPermission('keys:read') : false;
  const { tokenizationKeys, keysQueryStatus } = useTokenizationKeyPicker({
    enabled: canReadKeys,
  });

  const [selectedPolicyId, setSelectedPolicyId] = useState<string>(
    () =>
      (defaultPolicyId && candidatePolicies.some((p) => p.id === defaultPolicyId)
        ? defaultPolicyId
        : candidatePolicies[0]?.id) ?? '',
  );
  const [actionOverrides, setActionOverrides] = useState<Record<string, ColumnAction>>({});
  const [keyNameOverrides, setKeyNameOverrides] = useState<Record<string, string | null>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);

  const targetPolicy = useMemo(
    () => candidatePolicies.find((p) => p.id === selectedPolicyId) ?? candidatePolicies[0]!,
    [candidatePolicies, selectedPolicyId],
  );

  const schemaChangeIds = useMemo(() => changes.map((c) => c.id), [changes]);
  const previewQuery = usePreviewSchemaChangesForDraft(targetPolicy.id, schemaChangeIds);
  const isLinkedChild = Boolean(targetPolicy.parent_policy_id);
  const inheritanceQuery = usePolicyInheritance(targetPolicy.id, isLinkedChild);
  const applyMutation = useApplySchemaChangesToDraft();

  const inheritanceReadiness = getInheritanceEditReadiness({
    isLinkedChild,
    isLoading: inheritanceQuery.isLoading,
    isError: inheritanceQuery.isError,
    hasData: Boolean(inheritanceQuery.data),
  });
  const inheritanceEditBlocked = isInheritanceEditBlocked(inheritanceReadiness);
  const inheritanceOrigins = useMemo(
    () => buildPolicyInheritanceOriginMap(inheritanceQuery.data?.column_origins),
    [inheritanceQuery.data?.column_origins],
  );

  const isDriftTargetParentLocked = useCallback(
    (target: {
      schema_name: string;
      table_name: string;
      column_name?: string | null;
      change_kind: SchemaChange['change_kind'];
    }): boolean => {
      if (!isLinkedChild || inheritanceOrigins.size === 0) return false;
      const tKey = `${target.schema_name}.${target.table_name}`;
      if (target.column_name) {
        return isColumnLockedByParent(inheritanceOrigins, tKey, target.column_name);
      }
      if (target.change_kind === 'table_removed') {
        return isTableLockedByParent(inheritanceOrigins, tKey);
      }
      return false;
    },
    [isLinkedChild, inheritanceOrigins],
  );

  const eligibleSchemaChangeIds = useMemo(
    () => changes.filter((c) => !isDriftTargetParentLocked(c)).map((c) => c.id),
    [changes, isDriftTargetParentLocked],
  );

  const effectiveEnvironment = previewQuery.data?.environment ?? targetPolicy.environment;
  const baseVersionNum =
    previewQuery.data !== undefined
      ? previewQuery.data.base_version
      : (targetPolicy.latest_approved_version ??
        (targetPolicy.latest_version > 0 ? targetPolicy.latest_version : null));
  const nextDraftVersion = targetPolicy.latest_version + 1;
  const previewRows = useMemo<ConsolidatedDriftPreviewRow[]>(() => {
    const rawRows = previewQuery.data?.rows ?? [];
    const rowMap = new Map<string, ConsolidatedDriftPreviewRow>();
    for (const row of rawRows) {
      const targetKey = getPreviewRowKey(row);
      const existing = rowMap.get(targetKey);
      if (existing) {
        rowMap.set(targetKey, mergeDriftPreviewRow(existing, row));
      } else {
        rowMap.set(targetKey, { ...row, kinds: [row.change_kind] });
      }
    }
    return Array.from(rowMap.values());
  }, [previewQuery.data?.rows]);

  const lockedPreviewCount = useMemo(
    () => previewRows.filter((row) => isDriftTargetParentLocked(row)).length,
    [previewRows, isDriftTargetParentLocked],
  );

  const missingRequiredKeyCount = useMemo(() => {
    let count = 0;
    for (const row of previewRows) {
      if (!row.editable || isDriftTargetParentLocked(row)) continue;
      const rowKey = previewRowKey(row);
      const effectiveAction = actionOverrides[rowKey] ?? row.default_action ?? 'drop';
      if (!actionRequiresKeyName(effectiveAction)) continue;
      const effectiveKey =
        keyNameOverrides[rowKey] !== undefined
          ? keyNameOverrides[rowKey]
          : (row.existing_rule?.key_name ?? null);
      if (!effectiveKey?.trim()) {
        count += 1;
      }
    }
    return count;
  }, [previewRows, isDriftTargetParentLocked, actionOverrides, keyNameOverrides]);

  const hasPreviewError =
    previewQuery.isError ||
    (previewQuery.isPending && previewQuery.errorUpdateCount > 0 && !previewQuery.data);
  const isPreviewLoading = previewQuery.isPending && !hasPreviewError;
  const previewStatus: DriftPreviewStatus = hasPreviewError
    ? 'error'
    : isPreviewLoading || !previewQuery.data
      ? 'loading'
      : 'ready';
  const canSubmit =
    Boolean(previewQuery.data) &&
    baseVersionNum !== null &&
    !hasPreviewError &&
    !previewQuery.isFetching &&
    !inheritanceEditBlocked &&
    !inheritanceQuery.isFetching &&
    eligibleSchemaChangeIds.length > 0 &&
    missingRequiredKeyCount === 0;

  const armRetryFocusRestore = useDismissFocusRestore({
    isVisible: hasPreviewError,
    returnFocusRef: closeBtnRef,
  });

  const handleRetryPreview = () => {
    if (previewQuery.isFetching) return;
    armRetryFocusRestore();
    void previewQuery.refetch();
  };

  const handleActionOverrideChange = useCallback((rowKey: string, action: ColumnAction) => {
    setActionOverrides((prev) => ({
      ...prev,
      [rowKey]: action,
    }));
    if (!actionSupportsKeyName(action)) {
      setKeyNameOverrides((prev) => {
        if (!(rowKey in prev)) return prev;
        const next = { ...prev };
        delete next[rowKey];
        return next;
      });
    }
  }, []);

  const handleKeyNameOverrideChange = useCallback((rowKey: string, nextKey: string | null) => {
    setKeyNameOverrides((prev) => ({
      ...prev,
      [rowKey]: nextKey,
    }));
  }, []);

  const estimatePreviewRowSize = useCallback(
    (index: number) => {
      const row = previewRows[index];
      if (!row || !row.editable || isDriftTargetParentLocked(row)) {
        return PREVIEW_ROW_ESTIMATE_PX;
      }
      const rowKey = previewRowKey(row);
      const effectiveAction = actionOverrides[rowKey] ?? row.default_action ?? 'drop';
      return actionRequiresKeyName(effectiveAction)
        ? PREVIEW_ROW_KEY_PICKER_ESTIMATE_PX
        : PREVIEW_ROW_ESTIMATE_PX;
    },
    [previewRows, isDriftTargetParentLocked, actionOverrides],
  );

  const handleStageDraft = () => {
    if (!previewQuery.data || !canSubmit || applyMutation.isPending) return;
    setSubmitError(null);
    const columnOverrides: ApplyDriftColumnOverride[] = [];
    const seenOverrideKeys = new Set<string>();
    for (const row of previewRows) {
      if (!row.editable || !row.column_name) continue;
      if (isDriftTargetParentLocked(row)) continue;
      const key = previewRowKey(row);
      const hasActionOverride = actionOverrides[key] !== undefined;
      const hasKeyOverride = keyNameOverrides[key] !== undefined;
      if (!hasActionOverride && !hasKeyOverride) continue;
      const chosenAction = actionOverrides[key] ?? row.default_action;
      if (!chosenAction) continue;
      const overrideKey = `${row.schema_name}\0${row.table_name}\0${row.column_name}`;
      if (seenOverrideKeys.has(overrideKey)) continue;
      seenOverrideKeys.add(overrideKey);
      const effectiveKey =
        keyNameOverrides[key] !== undefined
          ? keyNameOverrides[key]
          : (row.existing_rule?.key_name ?? null);
      const trimmedKey = effectiveKey?.trim() || undefined;
      columnOverrides.push({
        schema_name: row.schema_name,
        table_name: row.table_name,
        column_name: row.column_name,
        action: chosenAction,
        classification: row.classification ?? undefined,
        ...(actionSupportsKeyName(chosenAction) && trimmedKey ? { key_name: trimmedKey } : {}),
      });
    }

    const firstTableKey = changes[0]
      ? `${changes[0].schema_name}.${changes[0].table_name}`
      : undefined;

    applyMutation.mutate(
      {
        policy_id: targetPolicy.id,
        schema_change_ids: eligibleSchemaChangeIds,
        column_overrides: columnOverrides,
      },
      {
        onSuccess: (result) => {
          onStaged(result, firstTableKey);
        },
        onError: (err) => {
          setSubmitError(errorMessage(err));
        },
      },
    );
  };

  const submitDisabledReason =
    baseVersionNum === null
      ? 'Target policy must have an existing version before staging drift changes.'
      : inheritanceReadiness.status === 'loading' || inheritanceReadiness.status === 'error'
        ? inheritanceReadiness.reason
        : inheritanceQuery.isFetching
          ? 'Refreshing parent inheritance status from server.'
          : hasPreviewError
            ? 'Resolve the preview error before staging drift changes.'
            : isPreviewLoading || previewQuery.isFetching
              ? 'Waiting for authoritative drift preview from server.'
              : eligibleSchemaChangeIds.length === 0
                ? 'All selected schema changes target parent-locked rules and cannot be modified in this child policy.'
                : missingRequiredKeyCount > 0
                  ? 'Select a tokenization key for each column using Character Substitution or Integer Key before staging.'
                  : undefined;

  return (
    <SlideOverDrawer
      open
      onClose={applyMutation.isPending ? () => {} : onClose}
      labelledBy={titleId}
      initialFocusRef={closeBtnRef}
      returnFocusRef={returnFocusRef}
      widthClassName="max-w-[440px]"
      bodyClassName="px-5 py-4 space-y-4"
      header={
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="min-w-0">
            <Heading level="drawer" id={titleId}>
              Apply Drift to Draft Policy
            </Heading>
            <p
              data-testid="apply-drift-target-summary"
              className="mt-1 font-mono text-xs text-slate-600 truncate"
            >
              Target: {targetPolicy.name} -&gt; Draft v{nextDraftVersion}
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            aria-label="Close drawer"
            disabled={applyMutation.isPending}
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 transition-colors cursor-pointer disabled:opacity-50"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      }
      footer={
        <div className="flex items-center justify-between gap-3 border-t border-slate-200 bg-slate-50 px-5 py-3">
          <OutlinedButton tone="neutral" disabled={applyMutation.isPending} onClick={onClose}>
            Cancel
          </OutlinedButton>
          <div className="flex flex-col items-end gap-1">
            <ActionButton
              tone="primary"
              pending={applyMutation.isPending}
              pendingLabel="Staging draft…"
              disabled={!canSubmit}
              disabledReason={submitDisabledReason}
              onClick={handleStageDraft}
            >
              {`Stage Draft v${nextDraftVersion}`}
            </ActionButton>
            {hasPreviewError && (
              <span className="text-[11px] text-slate-600">
                Resolve failed checks to stage draft
              </span>
            )}
          </div>
        </div>
      }
    >
      <LiveStatusRegion
        tone="warning"
        icon={null}
        testId="apply-drift-policies-snapshot-warning"
        message={
          policiesQueryState === 'error'
            ? 'Policy list refresh failed. Showing the target policy captured when you opened this drawer.'
            : null
        }
        className="rounded-lg border-amber-300 px-3 py-2 text-xs font-normal text-amber-900"
      />

      <div className="space-y-2">
        {candidatePolicies.length > 1 && (
          <div className="space-y-1">
            <label htmlFor={policySelectId} className="block text-xs font-semibold text-slate-700">
              Target policy
            </label>
            <Select
              id={policySelectId}
              value={targetPolicy.id}
              disabled={applyMutation.isPending}
              onChange={(e) => {
                setSelectedPolicyId(e.target.value);
                setActionOverrides({});
                setKeyNameOverrides({});
                setSubmitError(null);
              }}
              className="w-full rounded-md px-2.5 py-1.5 text-xs font-medium"
            >
              {candidatePolicies.map((pol) => (
                <option key={pol.id} value={pol.id}>
                  {pol.name} (v{pol.latest_approved_version ?? pol.latest_version} -&gt; Draft v
                  {pol.latest_version + 1})
                </option>
              ))}
            </Select>
          </div>
        )}

        <div
          data-testid="apply-drift-rules-sync-bar"
          className={
            previewStatus === 'error'
              ? 'flex items-center justify-between gap-2 rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-900'
              : 'flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700'
          }
        >
          <div className="flex items-center gap-2 min-w-0">
            {(() => {
              switch (previewStatus) {
                case 'loading':
                  return (
                    <>
                      <LoaderCircle
                        className="h-4 w-4 animate-spin text-indigo-600 shrink-0"
                        aria-hidden="true"
                      />
                      <span className="truncate">
                        Syncing {effectiveEnvironment} rules from server…
                      </span>
                    </>
                  );
                case 'error':
                  return (
                    <>
                      <TriangleExclamationPoint
                        className="h-4 w-4 text-rose-700 shrink-0"
                        aria-hidden="true"
                      />
                      <span className="truncate font-medium">Rules sync unavailable</span>
                    </>
                  );
                case 'ready':
                  return (
                    <>
                      <ShieldCheck
                        className="h-4 w-4 text-indigo-700 shrink-0"
                        aria-hidden="true"
                      />
                      <span className="truncate">
                        {effectiveEnvironment === 'lower-env'
                          ? 'Lower-env rules synced from server'
                          : 'Prod-analytics rules synced from server'}
                      </span>
                    </>
                  );
                default: {
                  const _exhaustive: never = previewStatus;
                  return _exhaustive;
                }
              }
            })()}
          </div>
          <span className="shrink-0 rounded border border-slate-200 bg-white px-2 py-0.5 font-mono text-[11px] font-medium text-slate-800">
            {effectiveEnvironment}
          </span>
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-slate-600">
          <span id={selectedChangesHeadingId}>
            Selected Changes ({previewQuery.data ? previewRows.length : changes.length})
          </span>
          {hasPreviewError ? (
            <Lock
              data-testid="apply-drift-preview-lock"
              className="h-3.5 w-3.5 text-slate-500 shrink-0"
              aria-hidden="true"
            />
          ) : (
            baseVersionNum !== null && (
              <span className="font-mono normal-case font-normal text-slate-600">
                Base: v{baseVersionNum}
              </span>
            )
          )}
        </div>

        <LoadingStatus
          active={isLinkedChild && inheritanceReadiness.status === 'loading'}
          testId="apply-drift-inheritance-loading"
          className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs font-medium text-slate-700"
        >
          <LoaderCircle
            className="h-3.5 w-3.5 animate-spin text-indigo-600 shrink-0"
            aria-hidden="true"
          />
          <span>Loading parent inheritance rules…</span>
        </LoadingStatus>

        {isLinkedChild && inheritanceReadiness.status === 'error' && (
          <div
            role="alert"
            data-testid="apply-drift-inheritance-error"
            className="rounded-lg border border-rose-300 bg-rose-50 px-3.5 py-3 text-xs text-rose-900 space-y-2"
          >
            <div className="flex items-start gap-2">
              <TriangleExclamationPoint
                className="h-4 w-4 text-rose-700 shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <div className="min-w-0 space-y-1">
                <p className="font-semibold text-rose-900">
                  Failed to load parent inheritance rules
                </p>
                <p className="text-rose-800 wrap-break-word">
                  {errorMessage(inheritanceQuery.error)} Staging is disabled until parent locks can
                  be verified.
                </p>
              </div>
            </div>
            <div className="pl-6">
              <OutlinedButton
                tone="danger"
                aria-disabled={inheritanceQuery.isFetching}
                aria-busy={inheritanceQuery.isFetching}
                onClick={() => {
                  if (!inheritanceQuery.isFetching) void inheritanceQuery.refetch();
                }}
                size="sm"
              >
                <RefreshCw
                  className={`h-3 w-3 ${inheritanceQuery.isFetching ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>{inheritanceQuery.isFetching ? 'Retrying…' : 'Retry'}</span>
              </OutlinedButton>
            </div>
          </div>
        )}

        {previewStatus === 'ready' && lockedPreviewCount > 0 && (
          <div
            data-testid="apply-drift-locked-summary"
            className="flex items-start gap-2 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs text-indigo-950"
          >
            <Lock className="h-3.5 w-3.5 text-indigo-700 shrink-0 mt-0.5" aria-hidden="true" />
            <p>
              Skipping {formatSkippedLockedColumnsPhrase(lockedPreviewCount)} locked by the parent
              policy. Mandatory parent rules cannot be overridden or removed.
            </p>
          </div>
        )}

        <LoadingStatus
          active={previewStatus === 'loading'}
          testId="apply-drift-preview-loading"
          className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-3 text-xs font-medium text-slate-700"
        >
          <LoaderCircle
            className="h-3.5 w-3.5 animate-spin text-indigo-600 shrink-0"
            aria-hidden="true"
          />
          <span>Loading authoritative drift preview…</span>
        </LoadingStatus>

        {previewStatus === 'loading' ? null : previewStatus === 'error' ? (
          <div
            role="alert"
            data-testid="apply-drift-preview-error"
            className="rounded-lg border border-rose-300 bg-rose-50 px-3.5 py-3 text-xs text-rose-900 space-y-2.5"
          >
            <div className="flex items-start gap-2">
              <TriangleExclamationPoint
                className="h-4 w-4 text-rose-700 shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <div className="min-w-0 space-y-1">
                <p className="font-semibold text-rose-900">
                  Failed to load authoritative drift preview
                </p>
                <p className="text-rose-800 wrap-break-word">{errorMessage(previewQuery.error)}</p>
              </div>
            </div>
            <div className="pl-6">
              <OutlinedButton
                tone="danger"
                aria-disabled={previewQuery.isFetching}
                aria-busy={previewQuery.isFetching}
                onClick={handleRetryPreview}
                size="sm"
              >
                <RefreshCw
                  className={`h-3 w-3 ${previewQuery.isFetching ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>{previewQuery.isFetching ? 'Retrying…' : 'Retry preview'}</span>
              </OutlinedButton>
            </div>
          </div>
        ) : (
          <VirtualizedList
            ariaLabelledBy={selectedChangesHeadingId}
            items={previewRows}
            estimateSize={estimatePreviewRowSize}
            overscan={PREVIEW_LIST_OVERSCAN}
            initialRect={PREVIEW_LIST_INITIAL_RECT}
            measureElement={true}
            getItemKey={getPreviewRowKey}
            itemClassName={getPreviewRowItemClassName}
            className="max-h-[420px] rounded-lg border border-slate-200 bg-white"
            data-testid="apply-drift-preview-list"
            renderItem={(row) => {
              const rowKey = previewRowKey(row);
              const rowParentLocked = isDriftTargetParentLocked(row);
              const rowTableKey = `${row.schema_name}.${row.table_name}`;
              const rowParentLockReason =
                rowParentLocked && !row.column_name && row.change_kind === 'table_removed'
                  ? (getTableExcludeLockReason(inheritanceOrigins, rowTableKey) ?? undefined)
                  : undefined;
              const currentKeyName =
                keyNameOverrides[rowKey] !== undefined
                  ? keyNameOverrides[rowKey]
                  : (row.existing_rule?.key_name ?? null);
              return (
                <ApplyDriftPreviewRow
                  row={row}
                  rowKey={rowKey}
                  currentValue={actionOverrides[rowKey] ?? row.default_action ?? 'drop'}
                  currentKeyName={currentKeyName}
                  tokenizationKeys={tokenizationKeys}
                  canReadKeys={canReadKeys}
                  keysQueryStatus={keysQueryStatus}
                  environment={effectiveEnvironment}
                  disabled={applyMutation.isPending}
                  isParentLocked={rowParentLocked}
                  parentLockReason={rowParentLockReason}
                  onActionChange={handleActionOverrideChange}
                  onKeyNameChange={handleKeyNameOverrideChange}
                />
              );
            }}
          />
        )}
      </div>

      <p data-testid="apply-drift-geo-note" className="text-xs text-slate-600">
        Need paired <span className="font-mono">geo</span> coordinate resampling? Stage a default
        action here, then configure latitude/longitude pairs in the Policy Editor.
      </p>

      {/* Four-eyes reminder banner */}
      <div
        data-testid="apply-drift-four-eyes-banner"
        className="flex items-start gap-2.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3.5 py-2.5 text-xs text-slate-800"
      >
        <Info className="h-4 w-4 text-indigo-700 shrink-0 mt-0.5" aria-hidden="true" />
        <p>
          Creates Draft v{nextDraftVersion}. Four-eyes approval is still required before runs use
          this version.
        </p>
      </div>

      {submitError && (
        <div
          role="alert"
          className="rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-800"
        >
          {submitError}
        </div>
      )}
    </SlideOverDrawer>
  );
}
