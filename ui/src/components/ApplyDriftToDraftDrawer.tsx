import { memo, useCallback, useId, useMemo, useRef, useState } from 'react';
import { Info, MinusCircle, PlusCircle, RefreshCw, X } from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  useApplySchemaChangesToDraft,
  useCatalog,
  useClassifications,
  usePolicyVersion,
} from '../api/hooks';
import type {
  ApplyDriftColumnOverride,
  ApplySchemaChangesToDraftResponse,
  CatalogTable,
  ClassificationLabel,
  ColumnAction,
  Policy,
  PolicyColumnRule,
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
  'null',
  'keep',
];

function computeSafeDefaultAction(
  label: ClassificationLabel | null,
  logicalType: string,
  columnName: string,
  environment: PolicyEnvironment,
): ColumnAction {
  if (!label) return 'drop';
  if (label === 'public') return 'keep';
  if (label === 'secret' || label === 'free_text_possible_phi') return 'drop';
  if (label === 'phi.direct') return 'tokenize';
  if (label === 'pii') {
    const lower = columnName.toLowerCase();
    if (
      environment === 'lower-env' &&
      (lower.includes('email') ||
        lower.includes('name') ||
        lower.includes('address') ||
        lower.includes('street') ||
        lower.includes('city'))
    ) {
      return 'fake';
    }
    return 'tokenize';
  }
  if (label === 'phi.quasi') {
    const lowerType = logicalType.toLowerCase();
    return lowerType.includes('date') || lowerType.includes('timestamp')
      ? 'date_shift'
      : 'generalize';
  }
  return 'redact';
}

function isSensitiveLabel(label: ClassificationLabel | null): boolean {
  return label !== null && label !== 'public';
}

function isActionForbiddenInLowerEnv(
  environment: PolicyEnvironment,
  label: ClassificationLabel | null,
  action: ColumnAction,
): boolean {
  if (environment !== 'lower-env') return false;
  if (action !== 'keep') return false;
  return (
    label === 'phi.direct' ||
    label === 'secret' ||
    label === 'free_text_possible_phi' ||
    label === 'pii'
  );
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

const PREVIEW_ROW_ESTIMATE_PX = 80;
const PREVIEW_LIST_OVERSCAN = 6;
const PREVIEW_LIST_INITIAL_RECT = { width: 400, height: 360 } as const;

function getCatalogTableKey(schemaName: string, tableName: string): string {
  return `${schemaName}\0${tableName}`;
}

interface PreviewRow {
  key: string;
  schemaName: string;
  tableName: string;
  columnName: string | null;
  typeHint: string | null;
  kind: SchemaChange['change_kind'];
  classification: ClassificationLabel | null;
  defaultAction: ColumnAction | null;
  existingRule: PolicyColumnRule | null;
  editable: boolean;
}

function getPreviewRowKey(row: PreviewRow): string {
  return `${row.kind}:${row.key}`;
}

function getPreviewRowItemClassName(_row: PreviewRow, index: number): string | undefined {
  return index > 0 ? 'border-t border-slate-200' : undefined;
}

interface ApplyDriftPreviewRowProps {
  row: PreviewRow;
  currentValue: ColumnAction;
  environment: PolicyEnvironment;
  disabled: boolean;
  onActionChange: (rowKey: string, action: ColumnAction) => void;
}

const ApplyDriftPreviewRow = memo(function ApplyDriftPreviewRow({
  row,
  currentValue,
  environment,
  disabled,
  onActionChange,
}: ApplyDriftPreviewRowProps) {
  const isRemoval = row.kind === 'column_removed' || row.kind === 'table_removed';
  const isAddition = row.kind === 'column_added' || row.kind === 'table_added';
  const identifier = row.columnName
    ? `${row.schemaName}.${row.tableName}.${row.columnName}`
    : `${row.schemaName}.${row.tableName}`;

  return (
    <div
      data-testid={`apply-drift-row-${row.columnName ?? row.tableName}`}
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
          {row.typeHint && (
            <span className="font-mono text-[11px] text-slate-500 shrink-0">({row.typeHint})</span>
          )}
        </div>

        {isRemoval ? (
          <span className="inline-flex items-center rounded-md border border-rose-300 bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-800 shrink-0">
            {row.kind === 'table_removed' ? 'Remove table' : 'Remove rule'}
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
        <p className="text-xs text-slate-600">
          {row.kind === 'table_removed'
            ? 'Removes stale table rule from the staged draft policy.'
            : row.existingRule
              ? `Removes stale PolicyColumnRule (currently ${formatColumnAction(row.existingRule.action)}).`
              : 'Removes stale column rule from the staged draft policy.'}
        </p>
      ) : row.editable ? (
        <div className="flex items-center justify-between gap-3">
          <label htmlFor={`drift-action-${row.key}`} className="text-xs text-slate-600">
            {isAddition ? 'Default transform' : 'Transform action'}
          </label>
          <Select
            id={`drift-action-${row.key}`}
            aria-label={`Transform for ${identifier}`}
            value={currentValue}
            disabled={disabled}
            onChange={(e) => onActionChange(row.key, e.target.value as ColumnAction)}
            className="rounded-md px-2 py-1 text-xs font-medium"
          >
            {DRIFT_TRANSFORM_ACTION_OPTIONS.map(({ action, label }) => (
              <option
                key={action}
                value={action}
                disabled={isActionForbiddenInLowerEnv(environment, row.classification, action)}
              >
                {label}
              </option>
            ))}
          </Select>
        </div>
      ) : (
        <p className="text-xs text-slate-600">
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
  snapshotId: string | null;
  onClose: () => void;
  onStaged: (result: ApplySchemaChangesToDraftResponse, firstTableKey: string | undefined) => void;
}

export function ApplyDriftToDraftDrawer({
  open,
  openKey,
  changes,
  candidatePolicies,
  defaultPolicyId,
  snapshotId,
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
      snapshotId={snapshotId}
      onClose={onClose}
      onStaged={onStaged}
    />
  );
}

function ApplyDriftToDraftDrawerContent({
  changes,
  candidatePolicies,
  defaultPolicyId,
  snapshotId,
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

  const baseVersionNum =
    targetPolicy.latest_approved_version ??
    (targetPolicy.latest_version > 0 ? targetPolicy.latest_version : null);
  const nextDraftVersion = targetPolicy.latest_version + 1;

  const effectiveSnapshotId = snapshotId ?? changes[0]?.snapshot_id ?? null;
  const catalogQuery = useCatalog(effectiveSnapshotId);
  const classificationsQuery = useClassifications(effectiveSnapshotId);
  const baseVersionQuery = usePolicyVersion(targetPolicy.id, baseVersionNum);
  const applyMutation = useApplySchemaChangesToDraft();

  const existingRuleByKey = useMemo(() => {
    const map = new Map<string, PolicyColumnRule>();
    const def = baseVersionQuery.data?.version.definition;
    if (!def) return map;
    for (const tbl of def.tables) {
      for (const col of tbl.columns) {
        map.set(`${tbl.schema_name}.${tbl.table_name}.${col.column}`, col);
      }
    }
    return map;
  }, [baseVersionQuery.data]);

  const classificationByKey = useMemo(() => {
    const map = new Map<string, ClassificationLabel>();
    for (const tbl of catalogQuery.data?.tables ?? []) {
      for (const col of tbl.columns) {
        if (col.classification_label) {
          map.set(
            `${tbl.schema_name}.${tbl.table_name}.${col.name}`,
            col.classification_label as ClassificationLabel,
          );
        }
      }
    }
    for (const sug of classificationsQuery.data ?? []) {
      const key = `${sug.table_ref}.${sug.column_name}`;
      if (!map.has(key)) {
        map.set(key, sug.suggested_label);
      }
    }
    return map;
  }, [catalogQuery.data, classificationsQuery.data]);

  const catalogTableByKey = useMemo(() => {
    const map = new Map<string, CatalogTable>();
    for (const tbl of catalogQuery.data?.tables ?? []) {
      const key = getCatalogTableKey(tbl.schema_name, tbl.table_name);
      if (!map.has(key)) {
        map.set(key, tbl);
      }
    }
    return map;
  }, [catalogQuery.data]);

  const previewRows = useMemo<PreviewRow[]>(() => {
    const rows: PreviewRow[] = [];
    for (const ch of changes) {
      if (ch.change_kind === 'table_added') {
        const catTbl = catalogTableByKey.get(getCatalogTableKey(ch.schema_name, ch.table_name));
        if (catTbl && catTbl.columns.length > 0) {
          for (const col of catTbl.columns) {
            const key = `${ch.schema_name}.${ch.table_name}.${col.name}`;
            const label = classificationByKey.get(key) ?? null;
            rows.push({
              key,
              schemaName: ch.schema_name,
              tableName: ch.table_name,
              columnName: col.name,
              typeHint: col.native_type || col.logical_type,
              kind: 'table_added',
              classification: label,
              defaultAction: computeSafeDefaultAction(
                label,
                col.logical_type,
                col.name,
                targetPolicy.environment,
              ),
              existingRule: existingRuleByKey.get(key) ?? null,
              editable: true,
            });
          }
        } else {
          rows.push({
            key: `${ch.schema_name}.${ch.table_name}`,
            schemaName: ch.schema_name,
            tableName: ch.table_name,
            columnName: null,
            typeHint: null,
            kind: 'table_added',
            classification: null,
            defaultAction: null,
            existingRule: null,
            editable: false,
          });
        }
      } else if (ch.change_kind === 'column_added' && ch.column_name) {
        const key = `${ch.schema_name}.${ch.table_name}.${ch.column_name}`;
        const label = classificationByKey.get(key) ?? null;
        rows.push({
          key,
          schemaName: ch.schema_name,
          tableName: ch.table_name,
          columnName: ch.column_name,
          typeHint: ch.new_native_type ?? ch.new_logical_type ?? null,
          kind: 'column_added',
          classification: label,
          defaultAction: computeSafeDefaultAction(
            label,
            ch.new_logical_type ?? ch.new_native_type ?? 'utf8',
            ch.column_name,
            targetPolicy.environment,
          ),
          existingRule: existingRuleByKey.get(key) ?? null,
          editable: true,
        });
      } else if (ch.change_kind === 'column_removed' && ch.column_name) {
        const key = `${ch.schema_name}.${ch.table_name}.${ch.column_name}`;
        rows.push({
          key,
          schemaName: ch.schema_name,
          tableName: ch.table_name,
          columnName: ch.column_name,
          typeHint: ch.previous_native_type ?? ch.previous_logical_type ?? null,
          kind: 'column_removed',
          classification: classificationByKey.get(key) ?? null,
          defaultAction: null,
          existingRule: existingRuleByKey.get(key) ?? null,
          editable: false,
        });
      } else if (ch.change_kind === 'table_removed') {
        rows.push({
          key: `${ch.schema_name}.${ch.table_name}`,
          schemaName: ch.schema_name,
          tableName: ch.table_name,
          columnName: null,
          typeHint: null,
          kind: 'table_removed',
          classification: null,
          defaultAction: null,
          existingRule: null,
          editable: false,
        });
      } else if (ch.column_name) {
        const key = `${ch.schema_name}.${ch.table_name}.${ch.column_name}`;
        const existing = existingRuleByKey.get(key) ?? null;
        const label = existing?.classification ?? classificationByKey.get(key) ?? null;
        rows.push({
          key,
          schemaName: ch.schema_name,
          tableName: ch.table_name,
          columnName: ch.column_name,
          typeHint: ch.new_native_type ?? ch.previous_native_type ?? null,
          kind: ch.change_kind,
          classification: label,
          defaultAction: existing?.action ?? null,
          existingRule: existing,
          editable: existing !== null,
        });
      }
    }
    return rows;
  }, [
    changes,
    catalogTableByKey,
    classificationByKey,
    existingRuleByKey,
    targetPolicy.environment,
  ]);

  const handleActionOverrideChange = useCallback((rowKey: string, action: ColumnAction) => {
    setActionOverrides((prev) => ({
      ...prev,
      [rowKey]: action,
    }));
  }, []);

  const handleStageDraft = () => {
    setSubmitError(null);
    const columnOverrides: ApplyDriftColumnOverride[] = [];
    for (const row of previewRows) {
      if (!row.editable || !row.columnName) continue;
      const chosenAction = actionOverrides[row.key];
      if (!chosenAction || chosenAction === row.defaultAction) continue;
      columnOverrides.push({
        schema_name: row.schemaName,
        table_name: row.tableName,
        column_name: row.columnName,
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
        schema_change_ids: changes.map((c) => c.id),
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

  const canSubmit = baseVersionNum !== null && !applyMutation.isPending;

  return (
    <SlideOverDrawer
      open
      onClose={applyMutation.isPending ? () => {} : onClose}
      labelledBy={titleId}
      initialFocusRef={closeBtnRef}
      widthClassName="max-w-[440px]"
    >
      {/* Drawer Header */}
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

      {/* Drawer Body */}
      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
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

        <div className="space-y-2">
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-slate-600">
            <span id={selectedChangesHeadingId}>Selected Changes ({previewRows.length})</span>
            {baseVersionNum !== null && (
              <span className="font-mono normal-case font-normal text-slate-500">
                Base: v{baseVersionNum}
              </span>
            )}
          </div>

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
            renderItem={(row) => (
              <ApplyDriftPreviewRow
                row={row}
                currentValue={actionOverrides[row.key] ?? row.defaultAction ?? 'drop'}
                environment={targetPolicy.environment}
                disabled={applyMutation.isPending}
                onActionChange={handleActionOverrideChange}
              />
            )}
          />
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
      </div>

      {/* Drawer Footer */}
      <div className="flex items-center justify-end gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3">
        <OutlinedButton
          tone="neutral"
          disabled={applyMutation.isPending}
          onClick={onClose}
          className="rounded-md px-3.5 py-1.5 text-xs font-semibold"
        >
          Cancel
        </OutlinedButton>
        <ActionButton
          tone="primary"
          pending={applyMutation.isPending}
          pendingLabel="Staging draft…"
          disabled={!canSubmit}
          disabledReason={
            baseVersionNum === null
              ? 'Target policy must have an existing version before staging drift changes.'
              : undefined
          }
          onClick={handleStageDraft}
          className="rounded-md px-4 py-1.5 text-xs font-semibold"
        >
          {`Stage Draft v${nextDraftVersion}`}
        </ActionButton>
      </div>
    </SlideOverDrawer>
  );
}
