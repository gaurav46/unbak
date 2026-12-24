import { useId, useMemo, useState, type SubmitEvent } from 'react';
import {
  AlertTriangle,
  Eye,
  Filter,
  GitCompareArrows,
  Info,
  Link2,
  Lock,
  Pencil,
  ShieldCheck,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import type {
  ColumnAction,
  PolicyColumnRule,
  PolicyEnvironment,
  PolicyTableRule,
  TransformPresetRecord,
} from '../api/types';
import { useSession } from '../context/SessionContext';
import {
  ActionButton,
  ClearableTextInput,
  FormField,
  OutlinedButton,
  TextInput,
  focusFieldById,
} from './FormControls';
import { LoadingStatus } from './LiveStatusRegion';
import { QueryErrorBanner } from './QueryErrorBanner';
import { ScrollableRegion } from './ScrollableRegion';
import { TransformPresetDrawer } from './TransformPresetDrawer';
import { useTablePreview } from './useTablePreview';

export interface TablePreviewPanelProps {
  policyId: string;
  snapshotId: string | null;
  environment: PolicyEnvironment;
  tableRule: PolicyTableRule;
  presets: readonly TransformPresetRecord[];
  editable: boolean;
  canAuthor: boolean;
  canPreview: boolean;
  onUpdateColumn: (columnName: string, patch: Partial<PolicyColumnRule>) => void;
}

type PreviewDisplayMode = 'preview' | 'source';

function actionBadgeTone(action: ColumnAction): string {
  switch (action) {
    case 'keep':
      return 'border-slate-200 bg-slate-100 text-slate-700';
    case 'drop':
    case 'null':
      return 'border-rose-200 bg-rose-50 text-rose-800';
    case 'tokenize':
      return 'border-indigo-200 bg-indigo-50 text-indigo-800';
    case 'fake':
      return 'border-violet-200 bg-violet-50 text-violet-800';
    case 'redact':
    case 'generalize':
    case 'date_shift':
    case 'json_mask':
    case 'xml_mask':
      return 'border-sky-200 bg-sky-50 text-sky-800';
    default:
      return 'border-slate-200 bg-slate-100 text-slate-700';
  }
}

export function TablePreviewPanel({
  policyId,
  snapshotId,
  environment,
  tableRule,
  presets,
  editable,
  canAuthor,
  canPreview,
  onUpdateColumn,
}: TablePreviewPanelProps) {
  const { hasPermission } = useSession();
  const canUnmask = hasPermission('samples:unmask');
  const filterInputId = useId();
  const reasonInputId = useId();

  const [displayMode, setDisplayMode] = useState<PreviewDisplayMode>('preview');
  const [showDiff, setShowDiff] = useState(false);
  const [rowFilter, setRowFilter] = useState('');
  const [selectedColumn, setSelectedColumn] = useState<string | null>(null);
  const [highlightedGroup, setHighlightedGroup] = useState<string | null>(null);

  const [showUnmaskForm, setShowUnmaskForm] = useState(false);
  const [reasonInput, setReasonInput] = useState('');
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [unmaskedReason, setUnmaskedReason] = useState<string | null>(null);

  const effectiveUnmaskedReason = canUnmask ? unmaskedReason : null;
  const tableRef = `${tableRule.schema_name}.${tableRule.table_name}`;

  const { preview, error, filterError, isLoading, retry } = useTablePreview({
    policyId,
    snapshotId,
    tableRule,
    rowFilter,
    enabled: canPreview,
    useUnmasked: canUnmask && effectiveUnmaskedReason !== null,
    reason: effectiveUnmaskedReason,
  });

  const activeColumnRule = useMemo(
    () =>
      selectedColumn ? (tableRule.columns.find((c) => c.column === selectedColumn) ?? null) : null,
    [selectedColumn, tableRule.columns],
  );

  // Build map of link_group -> list of column names for the Linked groups summary strip.
  const linkedGroups = useMemo(() => {
    const groups = new Map<string, string[]>();
    for (const col of tableRule.columns) {
      const group = col.action === 'fake' ? col.transform_params?.link_group?.trim() : undefined;
      if (group) {
        const list = groups.get(group) ?? [];
        list.push(col.column);
        groups.set(group, list);
      }
    }
    return Array.from(groups.entries()).map(([name, columns]) => ({ name, columns }));
  }, [tableRule.columns]);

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

  const handleUnmaskSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = reasonInput.trim();
    if (!trimmed) {
      setReasonError('Enter a business reason to audit unmasked preview access.');
      focusFieldById(reasonInputId);
      return;
    }
    setReasonError(null);
    setUnmaskedReason(trimmed);
    setShowUnmaskForm(false);
  };

  const handleReturnToMasked = () => {
    setUnmaskedReason(null);
    setReasonInput('');
    setReasonError(null);
  };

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
              className="inline-flex rounded-lg border border-slate-200 bg-slate-100/90 p-0.5"
            >
              <button
                type="button"
                data-testid="table-preview-mode-source"
                aria-pressed={displayMode === 'source'}
                onClick={() => setDisplayMode('source')}
                className={`rounded-md px-3 py-1 text-xs font-semibold transition-colors ${
                  displayMode === 'source'
                    ? 'bg-white text-indigo-700 shadow-xs ring-1 ring-slate-200/80'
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
                    ? 'bg-white text-indigo-700 shadow-xs ring-1 ring-slate-200/80'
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
                  ? 'border-indigo-300 bg-indigo-50 text-indigo-800'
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
                type="button"
                data-testid="table-preview-unmask-btn"
                aria-expanded={showUnmaskForm}
                onClick={() => {
                  setShowUnmaskForm((prev) => !prev);
                  setReasonError(null);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium"
              >
                <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                Unmask samples
              </OutlinedButton>
            ) : (
              <span
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-500"
                title="Requires samples:unmask permission"
              >
                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                Masked samples
              </span>
            )}
          </div>
        </div>

        {/* Audited Unmask Reason Form */}
        {showUnmaskForm && effectiveUnmaskedReason === null && canUnmask && (
          <form
            data-testid="table-preview-unmask-form"
            onSubmit={handleUnmaskSubmit}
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
              <OutlinedButton
                type="button"
                onClick={() => {
                  setShowUnmaskForm(false);
                  setReasonError(null);
                }}
                className="rounded-md px-2.5 py-1 text-xs"
              >
                Cancel
              </OutlinedButton>
              <ActionButton
                type="submit"
                data-testid="table-preview-unmask-submit"
                className="rounded-md px-3 py-1 text-xs font-semibold"
              >
                Unmask &amp; audit
              </ActionButton>
            </div>
          </form>
        )}

        {/* Row Predicate Filter Bar */}
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative flex-1 min-w-[220px]">
              <Filter
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                aria-hidden="true"
              />
              <ClearableTextInput
                id={filterInputId}
                data-testid="table-preview-row-filter"
                aria-label="Filter cached rows with RowPredicate expression"
                aria-invalid={Boolean(filterError)}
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
              {isLoading && (
                <LoadingStatus
                  data-testid="table-preview-loading"
                  className="inline-flex items-center gap-1.5 text-xs text-indigo-700"
                >
                  <span
                    className="inline-block h-2 w-2 animate-pulse rounded-full bg-indigo-600"
                    aria-hidden="true"
                  />
                  Updating…
                </LoadingStatus>
              )}
              <span
                data-testid="table-preview-row-count"
                className="whitespace-nowrap rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 font-medium text-slate-700"
              >
                {rowCountLabel}
              </span>
            </div>
          </div>

          {Boolean(filterError) && (
            <p
              data-testid="table-preview-filter-error"
              role="alert"
              className="flex items-start gap-1.5 rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-xs text-rose-800"
            >
              <AlertTriangle
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600"
                aria-hidden="true"
              />
              <span>
                <strong>Invalid filter:</strong> {errorMessage(filterError)} Showing last valid
                preview.
              </span>
            </p>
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
              <Link2 className="h-3.5 w-3.5 text-indigo-600" aria-hidden="true" />
              Linked groups:
            </span>
            {linkedGroups.map((group) => {
              const active = highlightedGroup === group.name;
              return (
                <button
                  key={group.name}
                  type="button"
                  data-testid={`table-preview-link-group-${group.name}`}
                  aria-pressed={active}
                  onClick={() =>
                    setHighlightedGroup((prev) => (prev === group.name ? null : group.name))
                  }
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-mono text-[11px] transition-colors ${
                    active
                      ? 'border-indigo-400 bg-indigo-100 font-semibold text-indigo-900'
                      : 'border-slate-200 bg-white text-slate-700 hover:border-indigo-300 hover:bg-indigo-50/50'
                  }`}
                >
                  <span className="font-semibold text-indigo-700">{group.name}</span>
                  <span className="text-slate-500">({group.columns.join(', ')})</span>
                </button>
              );
            })}
          </div>
        )}

        {/* General error banner (when no preview available) */}
        {Boolean(error) && <QueryErrorBanner error={error} onRetry={retry} />}

        {/* Policy warnings summary */}
        {allWarnings.length > 0 && (
          <div
            data-testid="table-preview-warnings"
            className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950 space-y-1"
          >
            <div className="flex items-center gap-1.5 font-semibold">
              <AlertTriangle className="h-3.5 w-3.5 text-amber-700" aria-hidden="true" />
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

        {/* Row-aligned multi-column grid */}
        {preview && (
          <ScrollableRegion
            axis="x"
            ariaLabel={`Row-aligned table preview for ${tableRef}`}
            className="rounded-lg border border-slate-200"
          >
            <table
              data-testid="table-preview-grid"
              aria-label={`Table preview for ${tableRef}`}
              className="w-full border-collapse text-left text-xs"
            >
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50">
                  <th
                    scope="col"
                    className="sticky left-0 z-10 w-10 border-r border-slate-200 bg-slate-50 px-2.5 py-2 text-center font-mono text-[11px] font-semibold text-slate-500"
                  >
                    #
                  </th>
                  {tableRule.columns.map((col) => {
                    const isSelected = selectedColumn === col.column;
                    const isLinkedHighlight = highlightedColumnSet.has(col.column);
                    const colResult = columnResultByName.get(col.column);
                    const hasWarnings = (colResult?.warnings.length ?? 0) > 0;
                    const linkGroup =
                      col.action === 'fake' ? col.transform_params?.link_group?.trim() : undefined;

                    return (
                      <th
                        key={col.column}
                        scope="col"
                        className={`min-w-[148px] border-r border-slate-200/80 p-0 align-top last:border-r-0 ${
                          isSelected
                            ? 'bg-indigo-50/90'
                            : isLinkedHighlight
                              ? 'bg-violet-50/70'
                              : ''
                        }`}
                      >
                        <button
                          type="button"
                          data-testid={`table-preview-col-header-${col.column}`}
                          aria-pressed={isSelected}
                          onClick={() =>
                            setSelectedColumn((prev) => (prev === col.column ? null : col.column))
                          }
                          className={`flex w-full flex-col gap-1 px-3 py-2 text-left transition-colors hover:bg-indigo-50/60 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-indigo-600 ${
                            isSelected ? 'border-b-2 border-indigo-600' : ''
                          }`}
                        >
                          <span className="flex items-center justify-between gap-1.5">
                            <span
                              className={`truncate font-mono text-xs font-semibold ${
                                isSelected ? 'text-indigo-900' : 'text-slate-900'
                              }`}
                              title={col.column}
                            >
                              {col.column}
                            </span>
                            <span className="inline-flex shrink-0 items-center gap-1">
                              {hasWarnings && (
                                <AlertTriangle
                                  className="h-3 w-3 text-amber-600"
                                  aria-label="Has warnings"
                                />
                              )}
                              <Pencil
                                className={`h-3 w-3 ${
                                  isSelected ? 'text-indigo-600' : 'text-slate-400'
                                }`}
                                aria-hidden="true"
                              />
                            </span>
                          </span>
                          <span className="flex flex-wrap items-center gap-1">
                            <span
                              className={`inline-flex items-center rounded border px-1.5 py-0.25 font-mono text-[10px] font-semibold ${actionBadgeTone(
                                col.action,
                              )}`}
                            >
                              {col.action}
                            </span>
                            {linkGroup && (
                              <span className="inline-flex items-center gap-0.5 rounded bg-violet-100 px-1.5 py-0.25 font-mono text-[10px] font-medium text-violet-800">
                                <Link2 className="h-2.5 w-2.5" aria-hidden="true" />
                                {linkGroup}
                              </span>
                            )}
                          </span>
                        </button>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {preview.rows.length === 0 ? (
                  <tr>
                    <td
                      colSpan={tableRule.columns.length + 1}
                      data-testid="table-preview-no-matching-rows"
                      className="px-4 py-8 text-center text-xs text-slate-500"
                    >
                      No cached rows match the current filter predicate.
                    </td>
                  </tr>
                ) : (
                  preview.rows.map((row) => (
                    <tr
                      key={row.row_index}
                      data-testid={`table-preview-row-${row.row_index}`}
                      className={
                        row.excluded
                          ? 'bg-rose-50/40 text-slate-400 line-through'
                          : 'hover:bg-slate-50/70'
                      }
                    >
                      <td className="sticky left-0 z-10 border-r border-slate-200 bg-white px-2.5 py-2 text-center font-mono text-[11px] text-slate-500">
                        <div className="flex flex-col items-center gap-0.5">
                          <span>{row.row_index + 1}</span>
                          {row.excluded && (
                            <span className="rounded bg-rose-100 px-1 py-0.25 text-[9px] font-semibold uppercase text-rose-700 no-underline">
                              excl
                            </span>
                          )}
                        </div>
                      </td>
                      {tableRule.columns.map((col) => {
                        const cell = row.cells[col.column];
                        const isSelected = selectedColumn === col.column;
                        const isLinkedHighlight = highlightedColumnSet.has(col.column);
                        const rawInput = cell?.input ?? null;
                        const rawOutput = cell?.output ?? null;
                        const changed =
                          displayMode === 'preview' &&
                          cell !== undefined &&
                          (cell.dropped || rawInput !== rawOutput);

                        const cellBg =
                          showDiff && changed
                            ? 'bg-indigo-50/60'
                            : isSelected
                              ? 'bg-indigo-50/25'
                              : isLinkedHighlight
                                ? 'bg-violet-50/25'
                                : '';

                        return (
                          <td
                            key={col.column}
                            className={`max-w-[240px] border-r border-slate-100 px-3 py-2 font-mono text-xs last:border-r-0 ${cellBg}`}
                            title={
                              displayMode === 'source'
                                ? (rawInput ?? 'NULL')
                                : cell?.dropped
                                  ? 'dropped'
                                  : (rawOutput ?? 'NULL')
                            }
                          >
                            {displayMode === 'source' ? (
                              rawInput === null ? (
                                <span className="italic text-slate-400">NULL</span>
                              ) : (
                                <span className="block truncate text-slate-700">{rawInput}</span>
                              )
                            ) : cell?.dropped ? (
                              <span className="inline-flex rounded bg-rose-50 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700">
                                dropped
                              </span>
                            ) : rawOutput === null ? (
                              <span className="italic text-slate-400">NULL</span>
                            ) : (
                              <div className="space-y-0.5">
                                <span
                                  className={`block truncate ${
                                    changed ? 'font-medium text-indigo-900' : 'text-slate-700'
                                  }`}
                                >
                                  {rawOutput}
                                </span>
                                {showDiff && changed && rawInput !== null && (
                                  <span className="block truncate text-[10px] text-slate-500 line-through">
                                    {rawInput}
                                  </span>
                                )}
                                {cell?.overridden && (
                                  <span className="inline-flex rounded bg-amber-100 px-1 py-0.25 text-[9px] font-semibold text-amber-900">
                                    when override
                                  </span>
                                )}
                              </div>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </ScrollableRegion>
        )}

        <p className="text-[11px] text-slate-500">
          Click any column header to open its rule panel alongside this grid. Edits refresh the
          table preview live without leaving this view.
        </p>
      </div>

      {/* Non-blocking docked Column Rule editor */}
      {activeColumnRule && (
        <TransformPresetDrawer
          key={`${policyId}:${tableRef}:${activeColumnRule.column}`}
          docked
          policyId={policyId}
          snapshotId={snapshotId}
          environment={environment}
          tableRule={tableRule}
          columnRule={activeColumnRule}
          presets={presets}
          editable={editable}
          canAuthor={canAuthor}
          canPreview={canPreview}
          onUpdateColumn={(patch) => onUpdateColumn(activeColumnRule.column, patch)}
          onClose={() => setSelectedColumn(null)}
        />
      )}
    </div>
  );
}
