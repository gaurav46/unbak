import { useMemo, useState, type RefObject, type SubmitEvent } from 'react';
import { LoaderCircle, TriangleExclamationPoint, X } from 'lucide-react';
import { usePipelineSyncSummary, usePolicyVersion } from '../../api/hooks';
import type { ClearPipelineRequest, Pipeline } from '../../api/types';
import {
  ActionButton,
  Checkbox,
  CheckboxGroup,
  OutlinedButton,
  Heading,
} from '../../components/FormControls';
import { LiveStatusRegion, LoadingStatus } from '../../components/LiveStatusRegion';
import { ModalDialog } from '../../components/ModalDialog';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { formatNumber, formatQualifiedTableName } from '../../lib/format';
import { formatTargetMode } from '../../lib/presentation';

export function ClearDestinationModal({
  pipeline,
  sinkName,
  initialSelectedTables,
  isSubmitting,
  returnFocusRef,
  onClose,
  onSubmit,
}: {
  pipeline: Pipeline | null;
  sinkName: string;
  initialSelectedTables?: readonly string[];
  isSubmitting: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onSubmit: (
    pipeline: Pipeline,
    body: ClearPipelineRequest,
    onError: (message: string) => void,
  ) => void;
}) {
  const policyVersionQuery = usePolicyVersion(
    pipeline?.policy_id ?? null,
    pipeline?.policy_version ?? null,
  );
  const syncSummaryQuery = usePipelineSyncSummary(pipeline?.id ?? null, {
    enabled: pipeline !== null,
    limit: 8,
  });

  const [scope, setScope] = useState<'all' | 'selected'>(() =>
    initialSelectedTables && initialSelectedTables.length > 0 ? 'selected' : 'all',
  );
  const [selectedTablesOverride, setSelectedTablesOverride] = useState<ReadonlySet<string> | null>(
    () =>
      initialSelectedTables && initialSelectedTables.length > 0
        ? new Set(initialSelectedTables)
        : null,
  );
  const [confirmed, setConfirmed] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [retryingPolicyError, setRetryingPolicyError] = useState<unknown>(null);

  const initialRequestedTables = useMemo(
    () => (initialSelectedTables ? Array.from(new Set(initialSelectedTables)) : []),
    [initialSelectedTables],
  );

  const policyVersionTables = policyVersionQuery.data?.version.definition.tables;
  const policyTableNames = useMemo(
    () =>
      (policyVersionTables ?? []).map((t) => formatQualifiedTableName(t.schema_name, t.table_name)),
    [policyVersionTables],
  );

  const rowsByTable = useMemo(() => {
    const map = new Map<string, number>();
    for (const row of syncSummaryQuery.data?.tables ?? []) {
      map.set(formatQualifiedTableName(row.table_schema, row.table_name), row.rows_out);
    }
    return map;
  }, [syncSummaryQuery.data?.tables]);

  const effectiveSelectedTables = useMemo(() => {
    if (policyTableNames.length === 0) {
      return new Set<string>();
    }
    if (selectedTablesOverride === null) {
      return new Set(policyTableNames);
    }
    const allowed = new Set(policyTableNames);
    const next = new Set<string>();
    for (const table of selectedTablesOverride) {
      if (allowed.has(table)) {
        next.add(table);
      }
    }
    return next;
  }, [selectedTablesOverride, policyTableNames]);

  const unmatchedPreselectedTables = useMemo(() => {
    if (
      policyVersionQuery.isLoading ||
      policyVersionQuery.isError ||
      policyTableNames.length === 0 ||
      initialRequestedTables.length === 0
    ) {
      return [];
    }
    const allowed = new Set(policyTableNames);
    return initialRequestedTables.filter((table) => !allowed.has(table));
  }, [
    policyVersionQuery.isLoading,
    policyVersionQuery.isError,
    policyTableNames,
    initialRequestedTables,
  ]);

  const policyBannerError =
    policyVersionQuery.error ?? (policyVersionQuery.isFetching ? retryingPolicyError : null);

  if (!pipeline) return null;

  const totalTableCount = policyTableNames.length;
  const selectedCount = effectiveSelectedTables.size;
  const hasPolicyErrorWithoutTables = Boolean(policyBannerError) && policyTableNames.length === 0;
  const isLoadingPolicyTables = policyVersionQuery.isLoading && policyTableNames.length === 0;
  const isAwaitingPolicyTables =
    scope === 'selected' && (isLoadingPolicyTables || hasPolicyErrorWithoutTables);
  const displayTables = policyTableNames;
  const noTablesSelected = scope === 'selected' && !isAwaitingPolicyTables && selectedCount === 0;
  const missingTablesWarningMessage =
    scope === 'selected' && unmatchedPreselectedTables.length > 0
      ? `Preselected ${unmatchedPreselectedTables.length === 1 ? 'table' : 'tables'} ${unmatchedPreselectedTables.join(', ')} ${unmatchedPreselectedTables.length === 1 ? 'is' : 'are'} no longer in the active policy version.`
      : null;
  const submitDisabled = !confirmed || noTablesSelected || isAwaitingPolicyTables;

  const impactTargetTables =
    scope === 'selected'
      ? isAwaitingPolicyTables
        ? []
        : Array.from(effectiveSelectedTables)
      : policyTableNames;
  let estimatedImpactRows = 0;
  let estimatedImpactTablesWithStats = 0;
  for (const tableName of impactTargetTables) {
    const count = rowsByTable.get(tableName);
    if (count !== undefined) {
      estimatedImpactRows += count;
      estimatedImpactTablesWithStats += 1;
    }
  }
  const hasEstimatedImpact = estimatedImpactTablesWithStats > 0;
  const estimatedImpactScopeLabel =
    scope === 'selected'
      ? estimatedImpactTablesWithStats === impactTargetTables.length
        ? `${impactTargetTables.length} selected ${impactTargetTables.length === 1 ? 'table' : 'tables'}`
        : `${estimatedImpactTablesWithStats} of ${impactTargetTables.length} selected tables`
      : estimatedImpactTablesWithStats === impactTargetTables.length
        ? `${impactTargetTables.length} policy ${impactTargetTables.length === 1 ? 'table' : 'tables'}`
        : `${estimatedImpactTablesWithStats} of ${impactTargetTables.length} policy tables`;

  const toggleTable = (tableName: string) => {
    const next = new Set(effectiveSelectedTables);
    if (next.has(tableName)) {
      next.delete(tableName);
    } else {
      next.add(tableName);
    }
    setSelectedTablesOverride(next);
    setSubmitError(null);
  };

  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submitDisabled || isSubmitting) return;
    setSubmitError(null);

    const body: ClearPipelineRequest = {};
    if (scope === 'selected') {
      body.selected_tables = policyTableNames.filter((name) => effectiveSelectedTables.has(name));
    }

    onSubmit(pipeline, body, setSubmitError);
  };

  return (
    <ModalDialog
      open={pipeline !== null}
      onClose={onClose}
      labelledBy="clear-destination-title"
      returnFocusRef={returnFocusRef}
      preventClose={isSubmitting}
      className="w-full max-w-[460px] rounded-2xl border border-slate-200 bg-white shadow-xl overflow-hidden"
    >
      <form noValidate onSubmit={handleSubmit} className="text-xs">
        <div className="px-5 pt-5 pb-3.5 border-b border-slate-100 flex items-start justify-between gap-3">
          <div>
            <Heading level="dialog" id="clear-destination-title">
              Clear Destination
            </Heading>
            <p className="text-xs text-slate-500 mt-0.5">
              Remove synced destination rows for{' '}
              <span className="font-medium text-slate-700">{pipeline.name}</span>
            </p>
          </div>
          <button
            type="button"
            aria-label="Close Clear Destination dialog"
            disabled={isSubmitting}
            onClick={onClose}
            className="text-slate-400 hover:text-slate-600 p-1 rounded-lg hover:bg-slate-100 disabled:opacity-50"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <div
            role="note"
            className="flex items-start gap-2.5 p-3 rounded-xl bg-rose-50 border border-rose-200/80 text-xs text-rose-900"
          >
            <TriangleExclamationPoint
              className="h-4 w-4 text-rose-600 shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <p className="leading-relaxed">
              This empties destination tables in{' '}
              <span className="font-semibold">
                {sinkName} ({formatTargetMode(pipeline.target_mode)})
              </span>{' '}
              without reading source data or changing the approved policy.
              {hasEstimatedImpact && (
                <>
                  {' '}
                  Estimated impact:{' '}
                  <span className="font-semibold tabular-nums">
                    {formatNumber(estimatedImpactRows)} {estimatedImpactRows === 1 ? 'row' : 'rows'}
                  </span>{' '}
                  across {estimatedImpactScopeLabel}.
                </>
              )}
            </p>
          </div>

          <fieldset className="space-y-2.5">
            <legend className="block text-xs font-semibold text-slate-800">Tables to clear</legend>
            <div className="space-y-2">
              <label className="flex items-center gap-2.5 text-xs text-slate-700 cursor-pointer">
                <input
                  type="radio"
                  name="clear_scope"
                  value="all"
                  checked={scope === 'all'}
                  onChange={() => {
                    setScope('all');
                    setSubmitError(null);
                  }}
                  className="border-slate-300 text-rose-600 focus:ring-rose-500"
                />
                <span className={scope === 'all' ? 'font-medium text-slate-900' : undefined}>
                  All policy tables
                  {totalTableCount > 0
                    ? ` (${totalTableCount} ${totalTableCount === 1 ? 'table' : 'tables'})`
                    : ''}
                </span>
              </label>
              <label className="flex items-center gap-2.5 text-xs text-slate-700 cursor-pointer">
                <input
                  type="radio"
                  name="clear_scope"
                  value="selected"
                  checked={scope === 'selected'}
                  onChange={() => {
                    setScope('selected');
                    setSubmitError(null);
                  }}
                  className="border-slate-300 text-rose-600 focus:ring-rose-500"
                />
                <span className={scope === 'selected' ? 'font-medium text-slate-900' : undefined}>
                  Selected tables
                </span>
              </label>
            </div>

            {scope === 'selected' &&
              (hasPolicyErrorWithoutTables ? (
                <div className="ml-6 space-y-2">
                  {initialRequestedTables.length > 0 && (
                    <p className="text-[11px] text-slate-600">
                      Requested {initialRequestedTables.length === 1 ? 'table' : 'tables'}:{' '}
                      <span className="font-mono font-medium text-slate-900">
                        {initialRequestedTables.join(', ')}
                      </span>
                    </p>
                  )}
                  <QueryErrorBanner
                    tone="warning"
                    compact
                    testId="clear-destination-policy-error"
                    error={policyBannerError}
                    title="Unable to load policy tables. Verify policy tables before clearing selected tables, or switch to all policy tables."
                    onRetry={() => {
                      if (isSubmitting) return;
                      setRetryingPolicyError(policyBannerError);
                      void policyVersionQuery.refetch();
                    }}
                    isRetrying={policyVersionQuery.isFetching}
                  />
                </div>
              ) : (
                <CheckboxGroup
                  legend="Select tables to clear"
                  srOnlyLegend
                  error={noTablesSelected ? 'Select at least one table to clear.' : null}
                  errorId="clear-destination-tables-error"
                  errorLive="polite"
                  className="ml-6"
                >
                  <div
                    data-testid="clear-destination-table-list"
                    className={`rounded-xl border bg-slate-50/70 divide-y divide-slate-200/70 max-h-48 overflow-y-auto ${
                      noTablesSelected
                        ? 'border-rose-600 ring-2 ring-rose-600/20'
                        : 'border-slate-200'
                    }`}
                  >
                    <div className={isLoadingPolicyTables ? 'px-3 py-2.5 space-y-1.5' : undefined}>
                      {isLoadingPolicyTables && initialRequestedTables.length > 0 && (
                        <p className="text-[11px] text-slate-600">
                          Requested {initialRequestedTables.length === 1 ? 'table' : 'tables'}:{' '}
                          <span className="font-mono font-medium text-slate-900">
                            {initialRequestedTables.join(', ')}
                          </span>
                        </p>
                      )}
                      <LoadingStatus
                        active={isLoadingPolicyTables}
                        as="p"
                        className="flex items-center gap-1.5 text-xs text-slate-500"
                      >
                        <LoaderCircle
                          className="h-3.5 w-3.5 shrink-0 animate-spin text-slate-500"
                          aria-hidden="true"
                        />
                        <span>Loading policy tables…</span>
                      </LoadingStatus>
                    </div>
                    {isLoadingPolicyTables ? null : displayTables.length === 0 ? (
                      <p className="px-3 py-2.5 text-xs text-slate-500">
                        No policy tables available for this pipeline.
                      </p>
                    ) : (
                      displayTables.map((tableName) => {
                        const checked = effectiveSelectedTables.has(tableName);
                        const lastRows = rowsByTable.get(tableName);
                        return (
                          <label
                            key={tableName}
                            className="flex items-center justify-between px-3 py-2 text-xs cursor-pointer hover:bg-slate-100/60"
                          >
                            <span className="flex items-center gap-2.5 min-w-0">
                              <Checkbox
                                checked={checked}
                                onChange={() => toggleTable(tableName)}
                                className="shrink-0"
                              />
                              <span className="font-mono text-[11px] font-medium text-slate-800 truncate">
                                {tableName}
                              </span>
                            </span>
                            {lastRows !== undefined && (
                              <span className="text-[11px] text-slate-400 tabular-nums shrink-0 ml-2">
                                {formatNumber(lastRows)} {lastRows === 1 ? 'row' : 'rows'}
                              </span>
                            )}
                          </label>
                        );
                      })
                    )}
                  </div>
                </CheckboxGroup>
              ))}

            <LiveStatusRegion
              message={missingTablesWarningMessage}
              tone="warning"
              variant="compact"
              bannerTestId="clear-destination-missing-tables-warning"
              testId="clear-destination-missing-tables-status"
              className="ml-6 max-w-[calc(100%-1.5rem)]"
            />
          </fieldset>

          <label className="flex items-start gap-2.5 pt-1 text-xs text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => {
                setConfirmed(e.target.checked);
                setSubmitError(null);
              }}
              data-testid="clear-destination-confirm-checkbox"
              className="mt-0.5 rounded border-slate-300 text-rose-600 focus:ring-rose-500"
            />
            <span className="leading-snug">
              I understand this permanently empties the selected destination tables
            </span>
          </label>

          {submitError && (
            <div
              role="alert"
              data-testid="clear-destination-error"
              className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
            >
              {submitError}
            </div>
          )}
        </div>

        <div className="px-5 py-3.5 bg-slate-50/80 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2.5">
          <LiveStatusRegion
            message={isAwaitingPolicyTables ? 'Waiting for policy tables' : null}
            variant="inline"
            tone="info"
            testId="clear-destination-status-note"
            className="text-[11px] text-slate-600"
          />
          <div className="flex items-center gap-2.5">
            <OutlinedButton type="button" disabled={isSubmitting} onClick={onClose}>
              Cancel
            </OutlinedButton>
            <ActionButton
              type="submit"
              tone="danger"
              disabled={submitDisabled}
              pending={isSubmitting}
              preserveFocusWhenPending
              pendingLabel="Clearing…"
              data-testid="clear-destination-submit"
            >
              Clear Destination
            </ActionButton>
          </div>
        </div>
      </form>
    </ModalDialog>
  );
}
