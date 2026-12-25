import { memo, useCallback, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Info,
  Lock,
  MinusCircle,
  PlusCircle,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import { useApplySchemaChangesToDraft, usePreviewSchemaChangesForDraft } from '../api/hooks';
import type {
  ApplyDriftColumnOverride,
  ApplySchemaChangesToDraftResponse,
  ClassificationLabel,
  ColumnAction,
  DriftPreviewRow,
  Policy,
  PolicyEnvironment,
  SchemaChange,
} from '../api/types';
import { formatClassificationLabel, formatColumnAction } from '../lib/presentation';
import { ActionButton, OutlinedButton, Select } from './FormControls';
import { SlideOverDrawer } from './SlideOverDrawer';
import { VirtualizedList } from './VirtualizedList';

const DRIFT_TRANSFORM_ACTIONS: readonly ColumnAction[] = [
  'drop',
  'redact',
  'tokenize',
  'fake',
  'date_shift',
  'generalize',
  'cast',
  'null',
  'keep',
];

function isSensitiveLabel(label: ClassificationLabel | null): boolean {
  return label !== null && label !== 'public';
}

function formatActionOptionLabel(action: ColumnAction): string {
  if (action === 'drop') return 'Drop (exclude)';
  if (action === 'keep') return 'Keep (pass-through)';
  return formatColumnAction(action);
}

const DRIFT_TRANSFORM_ACTION_OPTIONS: readonly { action: ColumnAction; label: string }[] =
  DRIFT_TRANSFORM_ACTIONS.map((action) => ({
    action,
    label: formatActionOptionLabel(action),
  }));

const PREVIEW_ROW_ESTIMATE_PX = 96;
const PREVIEW_LIST_OVERSCAN = 6;
const PREVIEW_LIST_INITIAL_RECT = { width: 400, height: 360 } as const;

function previewRowKey(row: DriftPreviewRow): string {
  return row.column_name
    ? `${row.schema_name}.${row.table_name}.${row.column_name}`
    : `${row.schema_name}.${row.table_name}`;
}

function getPreviewRowKey(row: DriftPreviewRow): string {
  return `${row.change_kind}:${previewRowKey(row)}`;
}

function getPreviewRowItemClassName(_row: DriftPreviewRow, index: number): string | undefined {
  return index > 0 ? 'border-t border-slate-200' : undefined;
}

interface ApplyDriftPreviewRowProps {
  row: DriftPreviewRow;
  currentValue: ColumnAction;
  effectiveEnvironment: PolicyEnvironment;
  disabled: boolean;
  onActionChange: (rowKey: string, action: ColumnAction) => void;
}

const ApplyDriftPreviewRow = memo(function ApplyDriftPreviewRow({
  row,
  currentValue,
  effectiveEnvironment,
  disabled,
  onActionChange,
}: ApplyDriftPreviewRowProps) {
  const rowKey = previewRowKey(row);
  const isRemoval = row.change_kind === 'column_removed' || row.change_kind === 'table_removed';
  const isAddition = row.change_kind === 'column_added' || row.change_kind === 'table_added';
  const identifier = row.column_name
    ? `${row.schema_name}.${row.table_name}.${row.column_name}`
    : `${row.schema_name}.${row.table_name}`;
  const labelText = isAddition ? 'Default transform' : 'Transform action';
  const selectOptions =
    row.default_action && !DRIFT_TRANSFORM_ACTIONS.includes(row.default_action)
      ? [
          { action: row.default_action, label: formatActionOptionLabel(row.default_action) },
          ...DRIFT_TRANSFORM_ACTION_OPTIONS,
        ]
      : DRIFT_TRANSFORM_ACTION_OPTIONS;
  const forbiddenSet = new Set<ColumnAction>(row.forbidden_actions);

  return (
    <div
      data-testid={`apply-drift-row-${row.column_name ?? row.table_name}`}
      className="px-3.5 py-3 space-y-2 bg-white"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex items-center gap-1.5">
          {isRemoval ? (
            <MinusCircle className="h-3.5 w-3.5 text-rose-600 shrink-0" aria-hidden="true" />
          ) : isAddition ? (
            <PlusCircle className="h-3.5 w-3.5 text-emerald-700 shrink-0" aria-hidden="true" />
          ) : (
            <RefreshCw className="h-3.5 w-3.5 text-amber-700 shrink-0" aria-hidden="true" />
          )}
          <span className="font-mono text-xs font-medium text-slate-900 truncate">
            {identifier}
          </span>
          {row.type_hint && (
            <span className="font-mono text-[11px] text-slate-600 shrink-0">({row.type_hint})</span>
          )}
        </div>

        {isRemoval ? (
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

      {isRemoval ? (
        <p className="pl-5 text-xs text-slate-600">
          {row.change_kind === 'table_removed'
            ? 'Removes stale table rule from the staged draft policy.'
            : row.existing_rule
              ? `Removes stale column rule (currently ${formatColumnAction(row.existing_rule.action)}).`
              : 'Removes stale column rule from the staged draft policy.'}
        </p>
      ) : row.editable ? (
        <div className="space-y-1.5 pl-5">
          <div className="flex items-center justify-between gap-3">
            <label htmlFor={`drift-action-${rowKey}`} className="text-xs text-slate-600">
              {labelText}
            </label>
            <Select
              id={`drift-action-${rowKey}`}
              aria-label={`${labelText} for ${identifier}`}
              value={currentValue}
              disabled={disabled}
              onChange={(e) => onActionChange(rowKey, e.target.value as ColumnAction)}
              className="rounded-md px-2 py-1 text-xs font-medium"
            >
              {selectOptions.map(({ action, label }) => (
                <option key={action} value={action} disabled={forbiddenSet.has(action)}>
                  {label}
                </option>
              ))}
            </Select>
          </div>

          {row.forbidden_actions.length > 0 ? (
            <p
              data-testid={`apply-drift-blocked-note-${row.column_name ?? row.table_name}`}
              className="text-[11px] text-slate-500"
            >
              Blocked in lower-env: {row.forbidden_actions.map(formatColumnAction).join(', ')}
            </p>
          ) : (
            effectiveEnvironment === 'lower-env' &&
            isSensitiveLabel(row.classification) && (
              <p
                data-testid={`apply-drift-blocked-note-${row.column_name ?? row.table_name}`}
                className="text-[11px] text-slate-500"
              >
                All transforms allowed in lower-env
              </p>
            )
          )}
        </div>
      ) : (
        <p className="pl-5 text-xs text-slate-600">
          Preserves existing policy rule in the staged draft.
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
  onClose: () => void;
  onStaged: (result: ApplySchemaChangesToDraftResponse, firstTableKey: string | undefined) => void;
}

export function ApplyDriftToDraftDrawer({
  open,
  openKey,
  changes,
  candidatePolicies,
  defaultPolicyId,
  onClose,
  onStaged,
}: ApplyDriftToDraftDrawerProps) {
  if (!open || changes.length === 0 || candidatePolicies.length === 0) return null;

  return (
    <ApplyDriftToDraftDrawerContent
      key={`${defaultPolicyId ?? candidatePolicies[0]!.id}:${openKey}`}
      changes={changes}
      candidatePolicies={candidatePolicies}
      defaultPolicyId={defaultPolicyId}
      onClose={onClose}
      onStaged={onStaged}
    />
  );
}

function ApplyDriftToDraftDrawerContent({
  changes,
  candidatePolicies,
  defaultPolicyId,
  onClose,
  onStaged,
}: Omit<ApplyDriftToDraftDrawerProps, 'open' | 'openKey'>) {
  const titleId = useId();
  const policySelectId = useId();
  const selectedChangesHeadingId = useId();
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  const [selectedPolicyId, setSelectedPolicyId] = useState<string>(
    () =>
      (defaultPolicyId && candidatePolicies.some((p) => p.id === defaultPolicyId)
        ? defaultPolicyId
        : candidatePolicies[0]?.id) ?? '',
  );
  const [actionOverrides, setActionOverrides] = useState<Record<string, ColumnAction>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);

  const targetPolicy = useMemo(
    () => candidatePolicies.find((p) => p.id === selectedPolicyId) ?? candidatePolicies[0]!,
    [candidatePolicies, selectedPolicyId],
  );

  const schemaChangeIds = useMemo(() => changes.map((c) => c.id), [changes]);
  const previewQuery = usePreviewSchemaChangesForDraft(targetPolicy.id, schemaChangeIds);
  const applyMutation = useApplySchemaChangesToDraft();

  const effectiveEnvironment = previewQuery.data?.environment ?? targetPolicy.environment;
  const baseVersionNum =
    previewQuery.data !== undefined
      ? previewQuery.data.base_version
      : (targetPolicy.latest_approved_version ??
        (targetPolicy.latest_version > 0 ? targetPolicy.latest_version : null));
  const nextDraftVersion = targetPolicy.latest_version + 1;
  const previewRows = previewQuery.data?.rows ?? [];

  const isPreviewReady = Boolean(previewQuery.data) && !previewQuery.isError;
  const isRetryingPreview = previewQuery.isError && previewQuery.isFetching;

  const canSubmit =
    isPreviewReady &&
    baseVersionNum !== null &&
    !previewQuery.isFetching &&
    !applyMutation.isPending;

  const submitDisabledReason =
    baseVersionNum === null
      ? 'Target policy must have an existing version before staging drift changes.'
      : previewQuery.isError
        ? 'Resolve the preview error before staging drift changes.'
        : previewQuery.isPending || previewQuery.isFetching
          ? 'Waiting for authoritative drift preview from server.'
          : undefined;

  const handleActionOverrideChange = useCallback((rowKey: string, action: ColumnAction) => {
    setActionOverrides((prev) => ({
      ...prev,
      [rowKey]: action,
    }));
  }, []);

  const handleStageDraft = () => {
    if (!canSubmit || !previewQuery.data) return;
    setSubmitError(null);
    const columnOverrides: ApplyDriftColumnOverride[] = [];
    for (const row of previewQuery.data.rows) {
      if (!row.editable || !row.column_name) continue;
      const key = previewRowKey(row);
      const chosenAction = actionOverrides[key];
      if (!chosenAction) continue;
      columnOverrides.push({
        schema_name: row.schema_name,
        table_name: row.table_name,
        column_name: row.column_name,
        action: chosenAction,
        classification: row.classification ?? undefined,
      });
    }

    const firstTableKey = changes[0]
      ? `${changes[0].schema_name}.${changes[0].table_name}`
      : undefined;

    applyMutation.mutate(
      {
        policy_id: targetPolicy.id,
        schema_change_ids: schemaChangeIds,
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

  return (
    <SlideOverDrawer
      open
      onClose={applyMutation.isPending ? () => {} : onClose}
      labelledBy={titleId}
      initialFocusRef={closeBtnRef}
      widthClassName="max-w-[440px]"
      bodyClassName="px-5 py-4 space-y-4"
      header={
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="text-base font-semibold text-slate-900">
              Apply Drift to Draft Policy
            </h2>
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
          <OutlinedButton
            tone="neutral"
            disabled={applyMutation.isPending}
            onClick={onClose}
            className="rounded-md px-3.5 py-1.5 text-xs font-semibold"
          >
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
              className="rounded-md px-4 py-1.5 text-xs font-semibold"
            >
              {`Stage Draft v${nextDraftVersion}`}
            </ActionButton>
            {previewQuery.isError && (
              <span className="text-[11px] text-slate-600">
                Resolve preview error to stage draft
              </span>
            )}
          </div>
        </div>
      }
    >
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
          className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700"
        >
          <div className="flex items-center gap-2 min-w-0">
            <ShieldCheck className="h-4 w-4 text-indigo-700 shrink-0" aria-hidden="true" />
            <span className="truncate">
              {effectiveEnvironment === 'lower-env'
                ? 'Lower-env rules synced from server'
                : 'Prod-analytics rules synced from server'}
            </span>
          </div>
          <span className="shrink-0 rounded border border-slate-200 bg-white px-2 py-0.5 font-mono text-[11px] font-medium text-slate-800">
            {effectiveEnvironment}
          </span>
        </div>
      </div>

      {previewQuery.isError && (
        <div
          role="alert"
          data-testid="apply-drift-preview-error"
          className="rounded-lg border border-rose-300 bg-rose-50 px-3.5 py-3 text-xs text-rose-900 space-y-2.5"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 text-rose-700 shrink-0 mt-0.5" aria-hidden="true" />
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
              disabled={isRetryingPreview}
              onClick={() => void previewQuery.refetch()}
              className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-semibold"
            >
              <RefreshCw
                className={`h-3 w-3 ${isRetryingPreview ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>{isRetryingPreview ? 'Retrying…' : 'Retry preview'}</span>
            </OutlinedButton>
          </div>
        </div>
      )}

      <div className="space-y-2">
        <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-slate-600">
          <span id={selectedChangesHeadingId}>
            Selected Changes ({isPreviewReady ? previewRows.length : changes.length})
          </span>
          {previewQuery.isError ? (
            <Lock className="h-3.5 w-3.5 text-slate-500 shrink-0" aria-hidden="true" />
          ) : (
            baseVersionNum !== null && (
              <span className="font-mono normal-case font-normal text-slate-600">
                Base: v{baseVersionNum}
              </span>
            )
          )}
        </div>

        {previewQuery.isPending ? (
          <div
            role="status"
            aria-label="Loading drift preview"
            data-testid="apply-drift-preview-loading"
            className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white overflow-hidden"
          >
            {Array.from({ length: Math.min(Math.max(changes.length, 2), 4) }).map((_, idx) => (
              <div key={idx} className="px-3.5 py-3 space-y-2.5 animate-pulse">
                <div className="flex items-center justify-between gap-3">
                  <div className="h-3.5 w-48 rounded bg-slate-200" />
                  <div className="h-4 w-16 rounded bg-slate-200" />
                </div>
                <div className="flex items-center justify-between gap-3 pl-5">
                  <div className="h-3 w-24 rounded bg-slate-100" />
                  <div className="h-7 w-36 rounded bg-slate-200" />
                </div>
              </div>
            ))}
          </div>
        ) : previewQuery.isError ? (
          <div
            data-testid="apply-drift-locked-preview"
            className="rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-2"
          >
            {changes.map((ch) => {
              const identifier = ch.column_name
                ? `${ch.schema_name}.${ch.table_name}.${ch.column_name}`
                : `${ch.schema_name}.${ch.table_name}`;
              return (
                <div
                  key={ch.id}
                  className="rounded-md border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 truncate"
                >
                  {identifier}
                </div>
              );
            })}
            <p className="text-xs text-slate-600 pt-0.5">
              Waiting for authoritative preview before configuring transforms.
            </p>
          </div>
        ) : (
          <VirtualizedList
            ariaLabelledBy={selectedChangesHeadingId}
            items={previewRows}
            estimateSize={PREVIEW_ROW_ESTIMATE_PX}
            overscan={PREVIEW_LIST_OVERSCAN}
            initialRect={PREVIEW_LIST_INITIAL_RECT}
            measureElement={true}
            getItemKey={getPreviewRowKey}
            itemClassName={getPreviewRowItemClassName}
            className="max-h-[420px] rounded-lg border border-slate-200 bg-white"
            data-testid="apply-drift-preview-list"
            renderItem={(row) => {
              const rowKey = previewRowKey(row);
              return (
                <ApplyDriftPreviewRow
                  row={row}
                  currentValue={actionOverrides[rowKey] ?? row.default_action ?? 'drop'}
                  effectiveEnvironment={effectiveEnvironment}
                  disabled={applyMutation.isPending}
                  onActionChange={handleActionOverrideChange}
                />
              );
            }}
          />
        )}
      </div>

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
