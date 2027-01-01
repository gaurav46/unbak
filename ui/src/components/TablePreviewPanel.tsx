import { memo, useCallback, useId, useMemo, useRef, useState, type SubmitEvent } from 'react';
import {
  Eye,
  Funnel,
  GitCompareArrows,
  Info,
  LinkHorizontal,
  Lock,
  ShieldCheck,
  TriangleExclamationPoint,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import type {
  CatalogTable,
  ClassificationLabel,
  JsonColumnSchema,
  PolicyColumnRule,
  PolicyEnvironment,
  PolicyTableRule,
  PolicyVirtualForeignKey,
  TransformPresetRecord,
} from '../api/types';
import { useSession } from '../context/SessionContext';
import { normalizeTableWhereFilter } from '../lib/previewTableRule';
import { collectTableLinkGroups, type TableLinkGroupSummary } from '../lib/transformParams';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { DetailPopover } from './DetailPopover';
import {
  ActionButton,
  ClearableTextInput,
  FormField,
  OutlinedButton,
  TextInput,
  focusFieldById,
} from './FormControls';
import { GeoRuleDrawer, type GeoColumnPairUpdate } from './GeoRuleDrawer';
import { LoadingStatus } from './LiveStatusRegion';
import type { TableColumnOption } from './LeafTransformParamsEditor';
import type { PickerQueryStatus } from './PickerQueryState';
import { QueryErrorBanner } from './QueryErrorBanner';
import { TablePreviewGrid, type PreviewDisplayMode } from './TablePreviewGrid';
import { TransformPresetDrawer } from './TransformPresetDrawer';
import { useDisclosureProps } from './useDisclosureProps';
import { MAX_PREVIEW_COLUMNS, useTablePreview } from './useTablePreview';

export interface TablePreviewPanelProps {
  policyId: string;
  snapshotId: string | null;
  environment: PolicyEnvironment;
  tableRule: PolicyTableRule;
  presets: readonly TransformPresetRecord[];
  presetsQueryStatus?: PickerQueryStatus;
  editable: boolean;
  canAuthor: boolean;
  canPreview: boolean;
  onUpdateColumn: (columnName: string, patch: Partial<PolicyColumnRule>) => void;
  /** Atomic multi-column update handler used by paired editors such as `GeoRuleDrawer`. */
  onUpdateColumns?: (updates: readonly GeoColumnPairUpdate[]) => void;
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
  /** Worker-discovered JSON column schemas keyed by `schema.table:column`. */
  jsonSchemasByColumn?: ReadonlyMap<string, JsonColumnSchema>;
  onManagePresets?: () => void;
}

interface UnmaskReasonFormProps {
  id: string;
  onSubmitReason: (reason: string) => void;
  onCancel: () => void;
}

const UnmaskReasonForm = memo(function UnmaskReasonForm({
  id,
  onSubmitReason,
  onCancel,
}: UnmaskReasonFormProps) {
  const reasonInputId = useId();
  const [reasonInput, setReasonInput] = useState('');
  const [reasonError, setReasonError] = useState<string | null>(null);

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = reasonInput.trim();
    if (!trimmed) {
      setReasonError('Enter a business reason to audit unmasked preview access.');
      focusFieldById(reasonInputId);
      return;
    }
    setReasonError(null);
    onSubmitReason(trimmed);
  };

  return (
    <form
      id={id}
      data-testid="table-preview-unmask-form"
      onSubmit={handleSubmit}
      className="rounded-lg border border-amber-300 bg-amber-50/70 p-3 space-y-2.5"
    >
      <FormField
        id={reasonInputId}
        label="Business reason for audited unmasked preview"
        error={reasonError}
        hint="Access is recorded in the hash-chained audit log."
      >
        {(controlProps) => (
          <TextInput
            {...controlProps}
            value={reasonInput}
            onChange={(e) => {
              setReasonInput(e.target.value);
              if (reasonError) setReasonError(null);
            }}
            placeholder="e.g. Verify link_group email formatting for QA sign-off"
            className="w-full rounded-md bg-white px-2.5 py-1.5 text-xs"
          />
        )}
      </FormField>
      <div className="flex items-center justify-end gap-2">
        <OutlinedButton type="button" onClick={onCancel} size="sm">
          Cancel
        </OutlinedButton>
        <ActionButton type="submit" data-testid="table-preview-unmask-submit" size="sm">
          Unmask &amp; audit
        </ActionButton>
      </div>
    </form>
  );
});

function linkGroupPillClasses(action: TableLinkGroupSummary['action'], active: boolean): string {
  switch (action) {
    case 'continuous':
      return active
        ? 'border-emerald-600 bg-emerald-100 font-semibold text-emerald-900'
        : 'border-emerald-600 bg-emerald-50 text-emerald-900 hover:bg-emerald-100/70';
    case 'mixed':
      return active
        ? 'border-amber-600 bg-amber-100 font-semibold text-amber-900'
        : 'border-amber-600 bg-amber-50 text-amber-900 hover:bg-amber-100/70';
    case 'fake':
      return active
        ? 'border-violet-600 bg-violet-100 font-semibold text-violet-900'
        : 'border-violet-600 bg-violet-50 text-violet-900 hover:bg-violet-100/70';
  }
}

export function TablePreviewPanel({
  policyId,
  snapshotId,
  environment,
  tableRule,
  presets,
  presetsQueryStatus,
  editable,
  canAuthor,
  canPreview,
  onUpdateColumn,
  onUpdateColumns,
  catalogColumns,
  catalogClassifications,
  allTables,
  catalogTables,
  virtualForeignKeys,
  jsonSchemasByColumn,
  onManagePresets,
}: TablePreviewPanelProps) {
  const { hasPermission } = useSession();
  const canUnmask = hasPermission('samples:unmask');
  const filterInputId = useId();
  const filterErrorId = `${filterInputId}-error`;

  const [displayMode, setDisplayMode] = useState<PreviewDisplayMode>('preview');
  const [showDiff, setShowDiff] = useState(false);
  const [rowFilter, setRowFilter] = useState('');
  const [windowIndex, setWindowIndex] = useState(0);
  const [selectedColumnState, setSelectedColumnState] = useState<{
    column: string;
    drawerMode: 'transform' | 'geo';
  } | null>(null);
  const selectedColumn = selectedColumnState?.column ?? null;
  const [highlightedGroup, setHighlightedGroup] = useState<string | null>(null);

  const [showUnmaskForm, setShowUnmaskForm] = useState(false);
  const [unmaskedReason, setUnmaskedReason] = useState<string | null>(null);

  const drawerReturnFocusRef = useRef<HTMLButtonElement | null>(null);
  const unmaskButtonRef = useRef<HTMLButtonElement | null>(null);
  const returnToMaskedButtonRef = useRef<HTMLButtonElement | null>(null);

  const effectiveUnmaskedReason = canUnmask ? unmaskedReason : null;
  const isUnmasked = effectiveUnmaskedReason !== null;
  const isUnmaskFormVisible = showUnmaskForm && !isUnmasked && canUnmask;
  const unmaskDisclosure = useDisclosureProps({ open: isUnmaskFormVisible });
  const tableRef = `${tableRule.schema_name}.${tableRule.table_name}`;

  const armUnmaskSubmitFocusRestore = useDismissFocusRestore({
    isVisible: isUnmaskFormVisible,
    returnFocusRef: returnToMaskedButtonRef,
  });
  const armUnmaskCancelFocusRestore = useDismissFocusRestore({
    isVisible: isUnmaskFormVisible,
    returnFocusRef: unmaskButtonRef,
  });
  const armReturnToMaskedFocusRestore = useDismissFocusRestore({
    isVisible: isUnmasked,
    returnFocusRef: unmaskButtonRef,
  });

  const {
    preview,
    visibleColumns,
    columnWindow,
    error,
    filterError,
    isLoading,
    isStale,
    status,
    retry,
  } = useTablePreview({
    policyId,
    snapshotId,
    tableRule,
    rowFilter,
    windowIndex,
    enabled: canPreview,
    useUnmasked: canUnmask && effectiveUnmaskedReason !== null,
    reason: effectiveUnmaskedReason,
  });

  const activeColumnRule = useMemo(
    () =>
      selectedColumn ? (tableRule.columns.find((c) => c.column === selectedColumn) ?? null) : null,
    [selectedColumn, tableRule.columns],
  );

  const activeWhereFilter = normalizeTableWhereFilter(tableRule.where_filter);

  const excludedRowCount = useMemo(
    () => (preview ? preview.rows.filter((row) => row.excluded).length : null),
    [preview],
  );

  // Collect link_group metadata across both `fake` and `continuous` columns for the summary strip.
  const linkedGroups = useMemo(
    () => collectTableLinkGroups(tableRule.columns),
    [tableRule.columns],
  );

  const columnWindowByName = useMemo(() => {
    const map = new Map<string, number>();
    tableRule.columns.forEach((col, idx) => {
      map.set(col.column, Math.floor(idx / MAX_PREVIEW_COLUMNS));
    });
    return map;
  }, [tableRule.columns]);

  const visibleColumnNameSet = useMemo(
    () => new Set(visibleColumns.map((col) => col.column)),
    [visibleColumns],
  );

  // Identify link_groups that have at least one column in the current window and peers on another window.
  const splitLinkedGroups = useMemo(() => {
    if (columnWindow.windowCount <= 1) return [];
    const results: {
      name: string;
      action: TableLinkGroupSummary['action'];
      outsidePeers: { column: string; windowLabel: string }[];
    }[] = [];
    for (const group of linkedGroups) {
      const hasVisible = group.columns.some((c) => visibleColumnNameSet.has(c));
      const outside = group.columns.filter((c) => !visibleColumnNameSet.has(c));
      if (hasVisible && outside.length > 0) {
        results.push({
          name: group.name,
          action: group.action,
          outsidePeers: outside.map((colName) => {
            const wIdx = columnWindowByName.get(colName) ?? 0;
            const start = wIdx * MAX_PREVIEW_COLUMNS + 1;
            const end = Math.min((wIdx + 1) * MAX_PREVIEW_COLUMNS, columnWindow.totalColumns);
            return { column: colName, windowLabel: `columns ${start}-${end}` };
          }),
        });
      }
    }
    return results;
  }, [
    columnWindow.windowCount,
    columnWindow.totalColumns,
    linkedGroups,
    visibleColumnNameSet,
    columnWindowByName,
  ]);

  const highlightedColumnSet = useMemo(() => {
    if (!highlightedGroup) return new Set<string>();
    const match = linkedGroups.find((g) => g.name === highlightedGroup);
    return new Set(match?.columns ?? []);
  }, [highlightedGroup, linkedGroups]);

  const columnResultByName = useMemo(() => {
    const map = new Map<string, NonNullable<typeof preview>['columns'][number]>();
    for (const col of preview?.columns ?? []) {
      map.set(col.column, col);
    }
    return map;
  }, [preview]);

  const allWarnings = useMemo(() => {
    const items: { column: string; warning: string }[] = [];
    for (const col of preview?.columns ?? []) {
      for (const w of col.warnings) {
        items.push({ column: col.column, warning: w });
      }
    }
    return items;
  }, [preview]);

  const handleSubmitUnmaskReason = useCallback(
    (trimmedReason: string) => {
      armUnmaskSubmitFocusRestore();
      setUnmaskedReason(trimmedReason);
      setShowUnmaskForm(false);
    },
    [armUnmaskSubmitFocusRestore],
  );

  const handleCancelUnmaskForm = useCallback(() => {
    armUnmaskCancelFocusRestore();
    setShowUnmaskForm(false);
  }, [armUnmaskCancelFocusRestore]);

  const handleReturnToMasked = useCallback(() => {
    armReturnToMaskedFocusRestore();
    setUnmaskedReason(null);
  }, [armReturnToMaskedFocusRestore]);

  const handleSelectColumn = useCallback(
    (columnName: string, triggerElement: HTMLButtonElement) => {
      drawerReturnFocusRef.current = triggerElement;
      if (selectedColumn === columnName) {
        setSelectedColumnState(null);
        return;
      }
      const targetWindow = columnWindowByName.get(columnName);
      if (targetWindow !== undefined) {
        setWindowIndex(targetWindow);
      }
      setSelectedColumnState({ column: columnName, drawerMode: 'transform' });
    },
    [selectedColumn, columnWindowByName],
  );

  const activeColumnName = activeColumnRule?.column ?? null;
  const isGeoDrawerOpen =
    activeColumnRule !== null &&
    (activeColumnRule.action === 'geo' || selectedColumnState?.drawerMode === 'geo');

  const handleUpdateActiveColumn = useCallback(
    (patch: Partial<PolicyColumnRule>) => {
      if (activeColumnName !== null) {
        onUpdateColumn(activeColumnName, patch);
      }
    },
    [activeColumnName, onUpdateColumn],
  );

  const handleApplyGeoPair = useCallback(
    (updates: readonly GeoColumnPairUpdate[]) => {
      if (updates.length === 0) return;
      if (onUpdateColumns) {
        onUpdateColumns(updates);
        return;
      }
      for (const update of updates) {
        onUpdateColumn(update.column, update.patch);
      }
    },
    [onUpdateColumn, onUpdateColumns],
  );

  const handleRequestGeoEditor = useCallback(() => {
    setSelectedColumnState((prev) => (prev ? { ...prev, drawerMode: 'geo' } : prev));
  }, []);

  const handleCloseDrawer = useCallback(() => {
    setSelectedColumnState(null);
  }, []);

  if (!canPreview) {
    return (
      <div
        data-testid="table-preview-no-permission"
        className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-600"
      >
        Preview requires <code className="font-mono text-xs">samples:view_masked</code> permission.
      </div>
    );
  }

  if (tableRule.columns.length === 0) {
    return (
      <div
        data-testid="table-preview-empty-columns"
        className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-600"
      >
        No allow-listed columns are configured for{' '}
        <span className="font-mono font-medium text-slate-900">{tableRef}</span>. Switch to the{' '}
        <strong>Rules</strong> tab to allow-list columns before previewing rows.
      </div>
    );
  }

  const rowCountLabel = preview
    ? `${preview.matched_rows} of ${preview.total_cached_rows} ${
        preview.sample_source === 'synthetic' ? 'synthetic' : 'cached'
      } rows`
    : 'Loading rows…';

  return (
    <div data-testid="table-preview-panel" className="flex flex-col items-start gap-4 lg:flex-row">
      <div className="min-w-0 flex-1 w-full space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
        {/* Top Controls Row: Source/Preview toggle, Show diff, Unmask samples */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label="Preview value mode"
              className="inline-flex rounded-lg border border-outline bg-slate-100/90 p-0.5"
            >
              <button
                type="button"
                data-testid="table-preview-mode-source"
                aria-pressed={displayMode === 'source'}
                onClick={() => setDisplayMode('source')}
                className={`rounded-md px-3 py-1 text-xs font-semibold transition-colors ${
                  displayMode === 'source'
                    ? 'bg-white text-indigo-700 shadow-xs ring-1 ring-outline'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Source
              </button>
              <button
                type="button"
                data-testid="table-preview-mode-preview"
                aria-pressed={displayMode === 'preview'}
                onClick={() => setDisplayMode('preview')}
                className={`rounded-md px-3 py-1 text-xs font-semibold transition-colors ${
                  displayMode === 'preview'
                    ? 'bg-white text-indigo-700 shadow-xs ring-1 ring-outline'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Preview
              </button>
            </div>

            <button
              type="button"
              data-testid="table-preview-diff-toggle"
              aria-pressed={showDiff}
              disabled={displayMode === 'source'}
              onClick={() => setShowDiff((prev) => !prev)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                showDiff && displayMode === 'preview'
                  ? 'border-primary bg-indigo-50 text-indigo-800'
                  : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              <GitCompareArrows className="h-3.5 w-3.5" aria-hidden="true" />
              Show diff
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {effectiveUnmaskedReason !== null ? (
              <div
                data-testid="table-preview-unmasked-banner"
                className="inline-flex flex-wrap items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs text-amber-950"
              >
                <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-amber-700" aria-hidden="true" />
                <span className="font-medium">
                  Unmasked
                  {preview?.audit_entry_id ? ` · Audit ${preview.audit_entry_id.slice(0, 8)}` : ''}
                </span>
                <button
                  ref={returnToMaskedButtonRef}
                  type="button"
                  data-testid="table-preview-return-masked-btn"
                  onClick={handleReturnToMasked}
                  className="rounded border border-amber-400 bg-white px-2 py-0.5 text-[11px] font-semibold text-amber-900 hover:bg-amber-100"
                >
                  Return to masked
                </button>
              </div>
            ) : canUnmask ? (
              <OutlinedButton
                {...unmaskDisclosure.triggerProps}
                ref={unmaskButtonRef}
                type="button"
                data-testid="table-preview-unmask-btn"
                onClick={() => {
                  setShowUnmaskForm((prev) => !prev);
                }}
              >
                <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                Unmask samples
              </OutlinedButton>
            ) : (
              <DetailPopover
                heading="Masked samples"
                content="Requires samples:unmask permission"
                ariaLabel="Masked samples permission details"
                triggerClassName="inline-flex items-center gap-1 rounded-lg border border-outline bg-slate-50 px-2.5 py-1 text-xs text-slate-500 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
              >
                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                Masked samples
              </DetailPopover>
            )}
          </div>
        </div>

        {/* Audited Unmask Reason Form */}
        {isUnmaskFormVisible && (
          <UnmaskReasonForm
            id={unmaskDisclosure.panelProps.id}
            onSubmitReason={handleSubmitUnmaskReason}
            onCancel={handleCancelUnmaskForm}
          />
        )}

        {/* Row Predicate Filter Bar */}
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative flex-1 min-w-[220px]">
              <Funnel
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                aria-hidden="true"
              />
              <ClearableTextInput
                id={filterInputId}
                data-testid="table-preview-row-filter"
                aria-label="Filter cached rows with RowPredicate expression"
                aria-invalid={Boolean(filterError)}
                aria-describedby={filterError ? filterErrorId : undefined}
                value={rowFilter}
                onChange={(e) => setRowFilter(e.target.value)}
                onClear={() => setRowFilter('')}
                clearLabel="Clear row filter"
                placeholder="Filter rows (e.g. zip_code = '94107' AND ssn IS NOT NULL)"
                className={`w-full rounded-lg py-1.5 pl-8 pr-8 font-mono text-xs ${
                  filterError ? 'border-rose-400 bg-rose-50/40' : ''
                }`}
              />
            </div>

            <div className="flex items-center gap-2 text-xs text-slate-600">
              <LoadingStatus
                active={isLoading}
                testId={isLoading ? 'table-preview-loading' : undefined}
                className="inline-flex items-center gap-1.5 text-xs text-indigo-700"
              >
                <span
                  className="inline-block h-2 w-2 animate-pulse rounded-full bg-indigo-600"
                  aria-hidden="true"
                />
                Updating…
              </LoadingStatus>
              <span
                data-testid="table-preview-row-count"
                role="status"
                aria-live="polite"
                aria-atomic="true"
                className="whitespace-nowrap rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 font-medium text-slate-700"
              >
                {rowCountLabel}
              </span>
            </div>
          </div>

          {Boolean(filterError) && (
            <p
              id={filterErrorId}
              data-testid="table-preview-filter-error"
              role="alert"
              className="flex items-start gap-1.5 rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-xs text-rose-800"
            >
              <TriangleExclamationPoint
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600"
                aria-hidden="true"
              />
              <span>
                <strong>Invalid filter:</strong> {errorMessage(filterError)} Showing last valid
                preview.
              </span>
            </p>
          )}

          {activeWhereFilter && (
            <div
              data-testid="table-preview-where-filter-strip"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="font-medium text-slate-600">Table WHERE filter:</span>
                <code className="break-all rounded border border-slate-200 bg-white px-2 py-0.5 font-mono text-[11px] text-slate-900">
                  {activeWhereFilter}
                </code>
              </div>
              {excludedRowCount !== null && (
                <span
                  data-testid="table-preview-excluded-count"
                  className={`whitespace-nowrap rounded border px-2 py-0.5 font-mono text-[11px] font-medium ${
                    excludedRowCount > 0
                      ? 'border-rose-200 bg-rose-50 text-rose-800'
                      : 'border-slate-200 bg-white text-slate-600'
                  }`}
                >
                  {excludedRowCount} {excludedRowCount === 1 ? 'row' : 'rows'} excluded
                </span>
              )}
            </div>
          )}
        </div>

        {/* Synthetic rows fallback notice */}
        {preview?.sample_source === 'synthetic' && (
          <div
            data-testid="table-preview-synthetic-notice"
            className="flex items-start gap-2 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-950"
          >
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-700" aria-hidden="true" />
            <span>
              <strong>Synthetic rows:</strong> Cached discovery rows are not available for{' '}
              <code className="font-mono">{tableRef}</code>. Deterministic synthetic rows are shown
              to preview rules.
            </span>
          </div>
        )}

        {/* Linked groups summary strip */}
        {linkedGroups.length > 0 && (
          <div
            data-testid="table-preview-linked-groups"
            className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs"
          >
            <span className="inline-flex items-center gap-1 font-semibold text-slate-700">
              <LinkHorizontal className="h-3.5 w-3.5 text-indigo-600" aria-hidden="true" />
              Linked groups:
            </span>
            {linkedGroups.map((group) => {
              const active = highlightedGroup === group.name;
              const actionLabel = group.action === 'mixed' ? 'fake + continuous' : group.action;
              return (
                <button
                  key={group.name}
                  type="button"
                  data-testid={`table-preview-link-group-${group.name}`}
                  data-link-action={group.action}
                  aria-pressed={active}
                  onClick={() => {
                    setHighlightedGroup((prev) => {
                      const next = prev === group.name ? null : group.name;
                      if (
                        next !== null &&
                        !group.columns.some((c) => visibleColumnNameSet.has(c))
                      ) {
                        const firstCol = group.columns[0];
                        const targetWindow = firstCol
                          ? columnWindowByName.get(firstCol)
                          : undefined;
                        if (targetWindow !== undefined) {
                          setWindowIndex(targetWindow);
                        }
                      }
                      return next;
                    });
                  }}
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-mono text-[11px] transition-colors ${linkGroupPillClasses(
                    group.action,
                    active,
                  )}`}
                >
                  <LinkHorizontal className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span className="font-semibold">{group.name}</span>
                  <span className="opacity-80">({group.columns.join(', ')})</span>
                  <span aria-hidden="true">·</span>
                  <span>{actionLabel}</span>
                </button>
              );
            })}
          </div>
        )}

        {/* Split link_group notice when a linked peer sits in another 64-column window */}
        {splitLinkedGroups.length > 0 && (
          <div
            data-testid="table-preview-split-link-group-notice"
            className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950"
          >
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" aria-hidden="true" />
            <span>
              <strong>Linked peers on other windows:</strong>{' '}
              {splitLinkedGroups
                .map(
                  (g) =>
                    `${g.name} [${g.action === 'mixed' ? 'fake + continuous' : g.action}] (${g.outsidePeers
                      .map((p) => `${p.column} in ${p.windowLabel}`)
                      .join(', ')})`,
                )
                .join('; ')}
              .
            </span>
          </div>
        )}

        {/* Non-filter error banner (shown with Retry even when rowFilter is active or preview is retained) */}
        {Boolean(error) && (
          <QueryErrorBanner
            error={error}
            onRetry={retry}
            isRetrying={isLoading}
            compact
            testId="table-preview-error-banner"
          />
        )}

        {/* Policy warnings summary */}
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid="table-preview-warnings-live-region"
        >
          {allWarnings.length > 0 && (
            <div
              data-testid="table-preview-warnings"
              className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950 space-y-1"
            >
              <div className="flex items-center gap-1.5 font-semibold">
                <TriangleExclamationPoint
                  className="h-3.5 w-3.5 text-amber-700"
                  aria-hidden="true"
                />
                <span>
                  {allWarnings.length} policy validation{' '}
                  {allWarnings.length === 1 ? 'warning' : 'warnings'}
                </span>
              </div>
              <ul className="list-disc space-y-0.5 pl-4 text-[11px]">
                {allWarnings.slice(0, 4).map((item, idx) => (
                  <li key={`${item.column}-${idx}`}>
                    <code className="font-mono font-semibold">{item.column}</code>: {item.warning}
                  </li>
                ))}
                {allWarnings.length > 4 && (
                  <li className="list-none -ml-4 text-amber-800">
                    +{allWarnings.length - 4} more warnings
                  </li>
                )}
              </ul>
            </div>
          )}
        </div>

        {/* Compact Column-Window & Stale-Preview Toolbar */}
        {preview && (columnWindow.totalColumns > MAX_PREVIEW_COLUMNS || isStale) && (
          <div
            data-testid="table-preview-window-toolbar"
            className="flex flex-wrap items-center justify-between gap-2 pt-0.5"
          >
            <div className="flex flex-wrap items-center gap-2">
              {columnWindow.totalColumns > MAX_PREVIEW_COLUMNS && (
                <span
                  data-testid="table-preview-column-window-label"
                  className="text-xs font-medium text-slate-700"
                >
                  Columns {columnWindow.startIndex + 1}-{columnWindow.endIndex} of{' '}
                  {columnWindow.totalColumns}
                </span>
              )}
              {isStale && (
                <span
                  data-testid="table-preview-stale-notice"
                  className="inline-flex items-center gap-1.5 rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-900"
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-amber-600" aria-hidden="true" />
                  Stale preview
                </span>
              )}
            </div>
            {columnWindow.totalColumns > MAX_PREVIEW_COLUMNS && (
              <div className="flex items-center gap-1.5">
                <OutlinedButton
                  type="button"
                  data-testid="table-preview-window-prev"
                  disabled={!columnWindow.hasPrevious}
                  onClick={() => setWindowIndex(Math.max(0, columnWindow.windowIndex - 1))}
                  size="sm"
                >
                  Previous
                </OutlinedButton>
                <OutlinedButton
                  type="button"
                  data-testid="table-preview-window-next"
                  disabled={!columnWindow.hasNext}
                  onClick={() =>
                    setWindowIndex(
                      Math.min(columnWindow.windowCount - 1, columnWindow.windowIndex + 1),
                    )
                  }
                  size="sm"
                >
                  Next
                </OutlinedButton>
              </div>
            )}
          </div>
        )}

        {/* Row-aligned multi-column grid */}
        {preview && (
          <TablePreviewGrid
            tableRef={tableRef}
            columns={visibleColumns}
            rows={preview.rows}
            columnResultByName={columnResultByName}
            displayMode={displayMode}
            showDiff={showDiff}
            selectedColumn={selectedColumn}
            highlightedColumnSet={highlightedColumnSet}
            onSelectColumn={handleSelectColumn}
          />
        )}

        <p className="text-[11px] text-slate-600">
          Click any column header to open its rule panel alongside this grid. Edits refresh the
          table preview live without leaving this view.
        </p>
      </div>

      {/* Non-blocking docked Column Rule editor (or paired GeoRuleDrawer) */}
      {activeColumnRule && isGeoDrawerOpen && (
        <GeoRuleDrawer
          key={`${policyId}:${tableRef}:${activeColumnRule.column}:geo`}
          policyId={policyId}
          snapshotId={snapshotId}
          environment={environment}
          tableRule={tableRule}
          columnRule={activeColumnRule}
          catalogTable={catalogTables?.get(tableRef)}
          catalogClassifications={catalogClassifications}
          editable={editable}
          canPreview={canPreview}
          onApplyPair={handleApplyGeoPair}
          onClose={handleCloseDrawer}
          returnFocusRef={drawerReturnFocusRef}
        />
      )}
      {activeColumnRule && !isGeoDrawerOpen && (
        <TransformPresetDrawer
          key={`${policyId}:${tableRef}:${activeColumnRule.column}`}
          docked
          previewStatus={status}
          dockedPreviewColumnResult={columnResultByName.get(activeColumnRule.column) ?? null}
          policyId={policyId}
          snapshotId={snapshotId}
          environment={environment}
          tableRule={tableRule}
          columnRule={activeColumnRule}
          presets={presets}
          presetsQueryStatus={presetsQueryStatus}
          editable={editable}
          canAuthor={canAuthor}
          canPreview={canPreview}
          onUpdateColumn={handleUpdateActiveColumn}
          onRequestGeoEditor={handleRequestGeoEditor}
          onClose={handleCloseDrawer}
          onManagePresets={onManagePresets}
          returnFocusRef={drawerReturnFocusRef}
          catalogColumns={catalogColumns}
          catalogClassifications={catalogClassifications}
          allTables={allTables}
          catalogTables={catalogTables}
          virtualForeignKeys={virtualForeignKeys}
          jsonColumnSchema={
            jsonSchemasByColumn?.get(`${tableRef}:${activeColumnRule.column}`) ?? null
          }
        />
      )}
    </div>
  );
}
