import { useMemo, useRef, useState, type RefObject, type SubmitEvent } from 'react';
import { Play, Search, TriangleExclamationPoint, X } from 'lucide-react';
import { usePolicyVersion, useSnapshots } from '../../api/hooks';
import type { Pipeline, StartRunRequest } from '../../api/types';
import {
  ActionButton,
  Checkbox,
  CheckboxGroup,
  FormField,
  OutlinedButton,
  Select,
  TextInput,
  Heading,
} from '../../components/FormControls';
import { LiveStatusRegion, LoadingStatus } from '../../components/LiveStatusRegion';
import { ModalDialog } from '../../components/ModalDialog';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { useDismissFocusRestore } from '../../lib/useDismissFocusRestore';
import { formatQualifiedTableName, formatTimestamp } from '../../lib/format';
import { useDebouncedValue } from '../../lib/useDebouncedValue';

const DEFAULT_PARTITION_COUNT = 4;
const MIN_PARTITION_COUNT = 1;
const MAX_PARTITION_COUNT = 1024;

function validatePartitionCountInput(raw: string): {
  valid: boolean;
  value?: number;
  error?: string;
} {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { valid: true };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      valid: false,
      error: `Partition count must be an integer between ${MIN_PARTITION_COUNT} and ${MAX_PARTITION_COUNT}.`,
    };
  }
  const parsed = Number(trimmed);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_PARTITION_COUNT ||
    parsed > MAX_PARTITION_COUNT
  ) {
    return {
      valid: false,
      error: `Partition count must be an integer between ${MIN_PARTITION_COUNT} and ${MAX_PARTITION_COUNT}.`,
    };
  }
  return { valid: true, value: parsed };
}

export function RunOptionsModal({
  pipeline,
  initialSelectedTables,
  initialSnapshotId,
  canEnableDiagnosticLogs = false,
  isSubmitting,
  returnFocusRef,
  onClose,
  onSubmit,
}: {
  pipeline: Pipeline | null;
  initialSelectedTables?: readonly string[];
  initialSnapshotId?: string | null;
  canEnableDiagnosticLogs?: boolean;
  isSubmitting: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onSubmit: (pipeline: Pipeline, body: StartRunRequest, onError: (message: string) => void) => void;
}) {
  const snapshotsQuery = useSnapshots(pipeline?.connection_id ?? null);
  const snapshots = snapshotsQuery.data ?? [];
  const policyVersionQuery = usePolicyVersion(
    pipeline?.policy_id ?? null,
    pipeline?.policy_version ?? null,
  );
  const policyVersionData = policyVersionQuery.data;

  const [snapshotId, setSnapshotId] = useState(() => initialSnapshotId ?? '');
  const [partitionCount, setPartitionCount] = useState(String(DEFAULT_PARTITION_COUNT));
  const [diagnosticLogging, setDiagnosticLogging] = useState(false);
  const [diagnosticReason, setDiagnosticReason] = useState('');
  const [tableSearch, setTableSearch] = useState('');
  const [unlockedFullPipeline, setUnlockedFullPipeline] = useState(false);
  const [selectedTablesOverride, setSelectedTablesOverride] = useState<ReadonlySet<string> | null>(
    () =>
      initialSelectedTables && initialSelectedTables.length > 0
        ? new Set(initialSelectedTables)
        : null,
  );
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [retryingSnapshotsError, setRetryingSnapshotsError] = useState<unknown>(null);
  const [retryingPolicyError, setRetryingPolicyError] = useState<unknown>(null);
  const snapshotSelectRef = useRef<HTMLSelectElement | null>(null);
  const selectAllButtonRef = useRef<HTMLButtonElement | null>(null);
  const tableFilterInputRef = useRef<HTMLInputElement | null>(null);
  const submitButtonRef = useRef<HTMLButtonElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);

  const initialRequestedTables = useMemo(
    () => (initialSelectedTables ? Array.from(new Set(initialSelectedTables)) : []),
    [initialSelectedTables],
  );
  const isLockedToRequestedTables = initialRequestedTables.length > 0 && !unlockedFullPipeline;

  const policyVersionTables = policyVersionData?.version.definition.tables;
  const policyTableNames = useMemo(
    () =>
      (policyVersionTables ?? []).map((t) => formatQualifiedTableName(t.schema_name, t.table_name)),
    [policyVersionTables],
  );

  const effectiveSelectedTables = useMemo(() => {
    if (selectedTablesOverride === null) {
      return new Set(policyTableNames);
    }
    if (policyTableNames.length === 0) {
      return new Set(selectedTablesOverride);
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
      !isLockedToRequestedTables
    ) {
      return [];
    }
    const allowed = new Set(policyTableNames);
    return initialRequestedTables.filter((table) => !allowed.has(table));
  }, [
    policyVersionQuery.isLoading,
    policyVersionQuery.isError,
    policyTableNames,
    isLockedToRequestedTables,
    initialRequestedTables,
  ]);

  const normalizedSearch = tableSearch.trim().toLowerCase();
  const filteredTables = useMemo(() => {
    if (!normalizedSearch) return policyTableNames;
    return policyTableNames.filter((name) => name.toLowerCase().includes(normalizedSearch));
  }, [policyTableNames, normalizedSearch]);

  const debouncedTableSearch = useDebouncedValue(tableSearch, {
    flushImmediately: (value) => value.trim().length === 0,
  });
  const trimmedDebouncedTableSearch = debouncedTableSearch.trim();
  const normalizedDebouncedTableSearch = trimmedDebouncedTableSearch.toLowerCase();
  const debouncedFilteredTableCount = useMemo(() => {
    if (!normalizedDebouncedTableSearch) return policyTableNames.length;
    return policyTableNames.filter((name) =>
      name.toLowerCase().includes(normalizedDebouncedTableSearch),
    ).length;
  }, [policyTableNames, normalizedDebouncedTableSearch]);

  const snapshotsBannerError =
    snapshotsQuery.error ?? (snapshotsQuery.isFetching ? retryingSnapshotsError : null);
  const policyBannerError =
    policyVersionQuery.error ?? (policyVersionQuery.isFetching ? retryingPolicyError : null);

  const partitionValidation = validatePartitionCountInput(partitionCount);
  const armUnlockFocusRestore = useDismissFocusRestore({
    isVisible: Boolean(pipeline) && Boolean(policyBannerError) && isLockedToRequestedTables,
    returnFocusRef: partitionValidation.valid ? submitButtonRef : cancelButtonRef,
  });

  if (!pipeline) return null;

  const hasSnapshots = snapshots.length > 0;
  const hasMissingInitialSnapshot =
    Boolean(snapshotId) && !snapshots.some((snap) => snap.id === snapshotId);
  const hasSelectableSnapshot = hasSnapshots || hasMissingInitialSnapshot;
  const snapshotSelectDisabled = snapshotsQuery.isLoading || !hasSelectableSnapshot;
  const totalTableCount = policyTableNames.length;
  const tableFilterStatusMessage = !trimmedDebouncedTableSearch
    ? null
    : debouncedFilteredTableCount === 0
      ? `No tables match “${trimmedDebouncedTableSearch}”.`
      : `${debouncedFilteredTableCount} of ${totalTableCount} ${
          totalTableCount === 1 ? 'table' : 'tables'
        } matching “${trimmedDebouncedTableSearch}”`;
  const selectedCount = effectiveSelectedTables.size;
  const hasLoadedTables =
    !policyVersionQuery.isLoading && !policyVersionQuery.isError && totalTableCount > 0;
  const noTablesSelected = hasLoadedTables && selectedCount === 0;
  const isStrictSubset = hasLoadedTables && selectedCount > 0 && selectedCount < totalTableCount;
  const isAwaitingPolicyTables =
    isLockedToRequestedTables && (policyVersionQuery.isLoading || policyVersionQuery.isError);
  const effectivePartitionCount =
    partitionValidation.valid && partitionValidation.value !== undefined
      ? partitionValidation.value
      : DEFAULT_PARTITION_COUNT;
  const plannedPartitionsTotal = selectedCount * effectivePartitionCount;
  const submitDisabled = !partitionValidation.valid || noTablesSelected || isAwaitingPolicyTables;
  const showSelectiveSubmitLabel =
    isStrictSubset || (!hasLoadedTables && isLockedToRequestedTables);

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

  const handleSelectAll = () => {
    const next = new Set(effectiveSelectedTables);
    for (const tableName of filteredTables) {
      next.add(tableName);
    }
    setSelectedTablesOverride(next);
    setSubmitError(null);
  };

  const handleClearSelection = () => {
    if (selectAllButtonRef.current && !selectAllButtonRef.current.disabled) {
      selectAllButtonRef.current.focus();
    } else if (tableFilterInputRef.current && !tableFilterInputRef.current.disabled) {
      tableFilterInputRef.current.focus();
    }
    setSelectedTablesOverride(new Set());
    setSubmitError(null);
  };

  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submitDisabled || isSubmitting) return;
    setSubmitError(null);

    const body: StartRunRequest = {};
    if (snapshotId && hasSelectableSnapshot) {
      body.snapshot_id = snapshotId;
    }
    if (
      partitionValidation.value !== undefined &&
      partitionValidation.value !== DEFAULT_PARTITION_COUNT
    ) {
      body.partition_count = partitionValidation.value;
    }
    if (isStrictSubset) {
      body.selected_tables = policyTableNames.filter((name) => effectiveSelectedTables.has(name));
    }
    if (canEnableDiagnosticLogs && diagnosticLogging) {
      body.diagnostic_logging = true;
      const trimmedReason = diagnosticReason.trim();
      if (trimmedReason) {
        body.diagnostic_reason = trimmedReason;
      }
    }

    onSubmit(pipeline, body, setSubmitError);
  };

  return (
    <ModalDialog
      open={pipeline !== null}
      onClose={onClose}
      labelledBy="run-options-title"
      returnFocusRef={returnFocusRef}
      preventClose={isSubmitting}
      className="w-full max-w-[540px] rounded-xl border border-slate-200 bg-white shadow-xl"
    >
      <form noValidate onSubmit={handleSubmit} className="p-5 space-y-4 text-xs">
        <div className="flex items-start justify-between gap-3">
          <div>
            <Heading level="dialog" id="run-options-title">
              Run with Options
            </Heading>
            <p className="mt-0.5 text-xs text-slate-600">
              Configure optional run overrides for{' '}
              <span className="font-mono font-semibold">{pipeline.name}</span>.
            </p>
          </div>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            aria-label="Close run options dialog"
            className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="space-y-3.5">
          <div className="space-y-1.5">
            <label htmlFor="run-options-snapshot" className="block font-medium text-slate-700">
              Source snapshot
            </label>
            <Select
              ref={snapshotSelectRef}
              id="run-options-snapshot"
              value={hasSelectableSnapshot ? snapshotId : ''}
              disabled={snapshotSelectDisabled || isSubmitting}
              onChange={(e) => {
                setSnapshotId(e.target.value);
                setSubmitError(null);
              }}
              className="w-full rounded-md px-2.5 py-1.5"
            >
              <option value="">Latest snapshot (default)</option>
              {hasMissingInitialSnapshot && (
                <option value={snapshotId}>Snapshot {snapshotId}</option>
              )}
              {snapshots.map((snap) => (
                <option key={snap.id} value={snap.id}>
                  {snap.snapshot_key} ({formatTimestamp(snap.discovered_at)})
                </option>
              ))}
            </Select>
            <LoadingStatus
              active={snapshotsQuery.isLoading && !snapshotsBannerError}
              as="p"
              className="text-[11px] text-slate-500"
            >
              Loading snapshots…
            </LoadingStatus>
            {!snapshotsQuery.isLoading && !snapshotsBannerError && !hasSnapshots && (
              <p className="text-[11px] text-slate-500">
                No discovered snapshots yet. The run will use the latest available snapshot.
              </p>
            )}
            {Boolean(snapshotsBannerError) && (
              <QueryErrorBanner
                tone="warning"
                compact
                error={snapshotsBannerError}
                title="Unable to load snapshots. You can still start a run using the default latest snapshot."
                onRetry={() => {
                  if (isSubmitting) return;
                  setRetryingSnapshotsError(snapshotsBannerError);
                  void snapshotsQuery.refetch();
                }}
                isRetrying={snapshotsQuery.isFetching}
                returnFocusRef={snapshotSelectRef}
              />
            )}
          </div>

          <FormField
            id="run-options-partitions"
            label="Partition count"
            labelClassName="font-medium text-slate-700 mb-1"
            hint={
              <>
                Integer from {MIN_PARTITION_COUNT} to {MAX_PARTITION_COUNT} (defaults to{' '}
                {DEFAULT_PARTITION_COUNT} if left empty or unchanged).
              </>
            }
            error={!partitionValidation.valid ? partitionValidation.error : null}
            errorLive="polite"
          >
            {(fieldProps) => (
              <TextInput
                {...fieldProps}
                type="number"
                inputMode="numeric"
                min={MIN_PARTITION_COUNT}
                max={MAX_PARTITION_COUNT}
                step={1}
                value={partitionCount}
                disabled={isSubmitting}
                onChange={(e) => {
                  setPartitionCount(e.target.value);
                  setSubmitError(null);
                }}
                className="w-full rounded-md px-2.5 py-1.5"
              />
            )}
          </FormField>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-slate-700">Tables to process</span>
              {hasLoadedTables && (
                <div className="flex items-center gap-2 text-[11px]">
                  <span
                    data-testid="run-options-table-count"
                    className="text-slate-600 tabular-nums"
                  >
                    {selectedCount} of {totalTableCount}{' '}
                    {totalTableCount === 1 ? 'table' : 'tables'} selected
                  </span>
                  <span className="text-slate-300" aria-hidden="true">
                    ·
                  </span>
                  <button
                    ref={selectAllButtonRef}
                    type="button"
                    disabled={isSubmitting || filteredTables.length === 0}
                    onClick={handleSelectAll}
                    className="font-semibold text-indigo-700 hover:underline disabled:opacity-50"
                  >
                    Select all
                  </button>
                  <button
                    type="button"
                    disabled={isSubmitting || selectedCount === 0}
                    onClick={handleClearSelection}
                    className="font-semibold text-indigo-700 hover:underline disabled:opacity-50"
                  >
                    Clear
                  </button>
                </div>
              )}
            </div>

            {!hasLoadedTables && isLockedToRequestedTables && (
              <p className="text-[11px] text-slate-600">
                Locked to requested {initialRequestedTables.length === 1 ? 'table' : 'tables'}:{' '}
                <span className="font-mono font-medium text-slate-900">
                  {initialRequestedTables.join(', ')}
                </span>
              </p>
            )}

            <LoadingStatus
              active={policyVersionQuery.isLoading && !policyBannerError}
              as="p"
              className="text-[11px] text-slate-500"
            >
              Loading policy tables…
            </LoadingStatus>

            {Boolean(policyBannerError) &&
              (isLockedToRequestedTables ? (
                <div className="space-y-2">
                  <QueryErrorBanner
                    tone="warning"
                    compact
                    error={policyBannerError}
                    title="Unable to load policy tables. Selective run is paused to prevent an accidental full-pipeline run."
                    onRetry={() => {
                      if (isSubmitting) return;
                      setRetryingPolicyError(policyBannerError);
                      void policyVersionQuery.refetch();
                    }}
                    isRetrying={policyVersionQuery.isFetching}
                    returnFocusRef={selectAllButtonRef}
                  />
                  <div>
                    <button
                      type="button"
                      disabled={isSubmitting}
                      onClick={() => {
                        armUnlockFocusRestore();
                        setUnlockedFullPipeline(true);
                        setSelectedTablesOverride(null);
                        setSubmitError(null);
                      }}
                      className="text-[11px] font-medium text-slate-700 underline underline-offset-2 hover:text-slate-900 focus-ring-visible rounded disabled:opacity-50"
                    >
                      Switch to full-pipeline run
                    </button>
                  </div>
                </div>
              ) : (
                <QueryErrorBanner
                  tone="warning"
                  compact
                  error={policyBannerError}
                  title="Unable to load policy tables. You can still start a full-pipeline run."
                  onRetry={() => {
                    if (isSubmitting) return;
                    setRetryingPolicyError(policyBannerError);
                    void policyVersionQuery.refetch();
                  }}
                  isRetrying={policyVersionQuery.isFetching}
                  returnFocusRef={selectAllButtonRef}
                />
              ))}

            <div role="status" aria-live="polite" aria-atomic="true" className="empty:m-0">
              {hasLoadedTables && unmatchedPreselectedTables.length > 0 && (
                <div
                  data-testid="run-options-missing-tables-warning"
                  className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-[11px] text-amber-950"
                >
                  <TriangleExclamationPoint
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                    aria-hidden="true"
                  />
                  <span>
                    Requested {unmatchedPreselectedTables.length === 1 ? 'table' : 'tables'}{' '}
                    <span className="font-mono font-semibold">
                      {unmatchedPreselectedTables.join(', ')}
                    </span>{' '}
                    {unmatchedPreselectedTables.length === 1 ? 'is' : 'are'} no longer in the active
                    policy version.
                  </span>
                </div>
              )}
            </div>

            {hasLoadedTables && (
              <>
                <div className="relative">
                  <Search
                    className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                    aria-hidden="true"
                  />
                  <TextInput
                    ref={tableFilterInputRef}
                    id="run-options-table-filter"
                    type="text"
                    aria-label="Filter tables by schema or name"
                    placeholder="Filter tables by schema or name..."
                    value={tableSearch}
                    disabled={isSubmitting}
                    onChange={(e) => setTableSearch(e.target.value)}
                    className="w-full rounded-md pl-8 pr-2.5 py-1.5"
                  />
                </div>

                <LiveStatusRegion
                  message={tableFilterStatusMessage}
                  variant="inline"
                  tone="info"
                  className="sr-only"
                  testId="run-options-table-filter-status"
                />

                <CheckboxGroup
                  legend="Policy tables checklist"
                  srOnlyLegend
                  error={noTablesSelected ? 'Select at least one table to start a run.' : null}
                  errorId="run-options-tables-error"
                  errorLive="polite"
                >
                  <div
                    data-testid="run-options-table-list"
                    className={`max-h-[212px] overflow-y-auto divide-y divide-slate-200 rounded-lg border bg-white ${
                      noTablesSelected
                        ? 'border-rose-600 ring-2 ring-rose-600/20'
                        : 'border-slate-200'
                    }`}
                  >
                    {filteredTables.length === 0 ? (
                      <p className="px-3 py-4 text-center text-[11px] text-slate-500">
                        No tables match “{tableSearch.trim()}”.
                      </p>
                    ) : (
                      filteredTables.map((tableName) => {
                        const isChecked = effectiveSelectedTables.has(tableName);
                        return (
                          <label
                            key={tableName}
                            className={`flex items-center justify-between gap-3 px-3 py-2 cursor-pointer transition-colors ${
                              isChecked ? 'bg-indigo-50/70 hover:bg-indigo-50' : 'hover:bg-slate-50'
                            }`}
                          >
                            <span className="flex items-center gap-2.5 min-w-0">
                              <Checkbox
                                checked={isChecked}
                                disabled={isSubmitting}
                                onChange={() => toggleTable(tableName)}
                                className="shrink-0"
                              />
                              <span className="font-mono text-xs text-slate-900 truncate">
                                {tableName}
                              </span>
                            </span>
                            {isChecked && (
                              <span className="shrink-0 text-[11px] font-medium text-indigo-700 tabular-nums">
                                {effectivePartitionCount}{' '}
                                {effectivePartitionCount === 1 ? 'partition' : 'partitions'}
                              </span>
                            )}
                          </label>
                        );
                      })
                    )}
                  </div>
                </CheckboxGroup>
              </>
            )}
          </div>
        </div>

        <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
          <div className="flex items-start gap-2.5">
            <Checkbox
              id="run-options-diagnostic-checkbox"
              data-testid="run-options-diagnostic-checkbox"
              aria-describedby="run-options-diagnostic-helper"
              checked={canEnableDiagnosticLogs && diagnosticLogging}
              disabled={!canEnableDiagnosticLogs || isSubmitting}
              onChange={(e) => {
                setDiagnosticLogging(e.target.checked);
                setSubmitError(null);
              }}
              className="mt-0.5 shrink-0"
            />
            <div className="min-w-0 space-y-0.5">
              <label
                htmlFor="run-options-diagnostic-checkbox"
                className={`block text-xs font-semibold text-slate-900 ${
                  canEnableDiagnosticLogs && !isSubmitting ? 'cursor-pointer' : 'cursor-not-allowed'
                }`}
              >
                Enable diagnostic logging
              </label>
              <p id="run-options-diagnostic-helper" className="text-[11px] text-slate-600">
                {canEnableDiagnosticLogs
                  ? 'Retains unredacted data values in envelope-encrypted storage for 24 hours. Credentials stay scrubbed and every diagnostic view or download is audited.'
                  : 'Requires the runs:diagnostic_logs permission to capture unredacted diagnostic logs.'}
              </p>
            </div>
          </div>

          {canEnableDiagnosticLogs && diagnosticLogging && (
            <div className="mt-2.5 pl-6">
              <FormField
                id="run-options-diagnostic-reason"
                label="Diagnostic reason (optional)"
                extraDescribedBy="run-options-diagnostic-expiry"
              >
                {(fieldProps) => (
                  <TextInput
                    {...fieldProps}
                    data-testid="run-options-diagnostic-reason"
                    value={diagnosticReason}
                    disabled={isSubmitting}
                    maxLength={500}
                    onChange={(e) => setDiagnosticReason(e.target.value)}
                    placeholder="e.g. Investigate INC-4821 DateOfBirth parse failure"
                    className="mt-1 w-full text-xs py-1.5"
                  />
                )}
              </FormField>
            </div>
          )}

          <LiveStatusRegion
            id="run-options-diagnostic-expiry"
            tone="warning"
            variant="compact"
            icon={
              <TriangleExclamationPoint
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                aria-hidden="true"
              />
            }
            className="mt-2 ml-6 max-w-[calc(100%-1.5rem)] rounded-md px-2.5 py-1.5 text-[11px] font-normal"
            message={
              canEnableDiagnosticLogs && diagnosticLogging
                ? 'Diagnostic logs expire automatically after 24 hours and are purged while standard redacted logs remain available.'
                : null
            }
          />
        </div>

        {submitError && (
          <div
            role="alert"
            className="rounded-lg border border-rose-600 bg-rose-50 px-3 py-2 text-xs text-rose-800"
          >
            {submitError}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2.5 border-t border-slate-200">
          <span
            data-testid="run-options-planned-summary"
            className="text-[11px] text-slate-600 tabular-nums"
          >
            {hasLoadedTables
              ? selectedCount > 0
                ? `${plannedPartitionsTotal} ${plannedPartitionsTotal === 1 ? 'partition' : 'partitions'} planned across ${selectedCount} ${selectedCount === 1 ? 'table' : 'tables'}`
                : '0 partitions planned'
              : isLockedToRequestedTables
                ? 'Waiting for policy tables'
                : ''}
          </span>
          <div className="flex items-center gap-2">
            <OutlinedButton
              ref={cancelButtonRef}
              type="button"
              disabled={isSubmitting}
              onClick={onClose}
            >
              Cancel
            </OutlinedButton>
            <ActionButton
              ref={submitButtonRef}
              type="submit"
              disabled={submitDisabled}
              pending={isSubmitting}
              preserveFocusWhenPending
              pendingLabel="Starting…"
              icon={<Play className="h-3.5 w-3.5" aria-hidden="true" />}
            >
              {showSelectiveSubmitLabel ? 'Start Selective Run' : 'Start Run'}
            </ActionButton>
          </div>
        </div>
      </form>
    </ModalDialog>
  );
}
