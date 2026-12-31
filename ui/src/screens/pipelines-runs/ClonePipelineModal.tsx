import { useMemo, useState, type RefObject, type SubmitEvent } from 'react';
import { flushSync } from 'react-dom';
import { X } from 'lucide-react';
import { errorMessage } from '../../api/client';
import {
  PipelineTagSelector,
  useReconciledPipelineTagIds,
} from '../../components/PipelineTagControls';
import {
  useClonePipeline,
  usePipelines,
  usePolicies,
  usePolicyVersionSummaries,
  useSinks,
} from '../../api/hooks';
import type { DriftPolicy, Pipeline, TargetMode } from '../../api/types';
import {
  ActionButton,
  Checkbox,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  Select,
  TextInput,
  Heading,
  focusFieldById,
} from '../../components/FormControls';
import { LazyInlineSection } from '../../components/LazyInlineSection';
import { ModalDialog } from '../../components/ModalDialog';
import {
  defaultNamespaceModeForSink,
  sinkKindFromRecord,
  type DestinationNamingDraft,
} from '../../lib/destinationNaming';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { formatExecutionLimitsPreview } from '../../components/PipelineExecutionLimitsSection';
import { bytesToPipelineMemoryMib } from '../../lib/workerMemory';
import { DEFAULT_PRE_RUN_FRESHNESS_LIMIT_SECS } from './shared';
import {
  areDeadLetterPolicyDraftsEqual,
  areScheduleInputsEqual,
  BackfillNewColumnsField,
  createDeadLetterPolicyDraft,
  DestinationNamingSection,
  EMPTY_PIPELINES,
  getFirstDeadLetterErrorFieldId,
  MultiScheduleListEditor,
  PipelineDeadLetterPolicySection,
  PreRunFreshnessFields,
  ReadOnlyTargetModeField,
  serializeDeadLetterPolicy,
  usePipelineNamingPolicyTables,
  useScheduleRowDrafts,
  validateDeadLetterPolicyDraft,
  validatePipelineFormSubmission,
  type DeadLetterPolicyDraft,
} from './pipelineFormShared';

export function ClonePipelineModal({
  source,
  workspaceTags,
  workspaceTagsReady,
  returnFocusRef,
  onOpenManageTags,
  onClose,
  onCloned,
}: {
  source: Pipeline | null;
  workspaceTags: readonly Pipeline['tags'][number][];
  workspaceTagsReady: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onOpenManageTags?: (returnFocusTo?: HTMLElement | null) => void;
  onClose: () => void;
  onCloned: (created: Pipeline) => void;
}) {
  const clonePipeline = useClonePipeline();
  const policiesQuery = usePolicies();
  const policies = policiesQuery.data ?? [];
  const sinksQuery = useSinks();
  const sinks = sinksQuery.data ?? [];
  const pipelinesQuery = usePipelines();
  const allPipelines = pipelinesQuery.data ?? EMPTY_PIPELINES;

  const [name, setName] = useState(() => (source ? `${source.name} (Copy)` : ''));
  const [policyId, setPolicyId] = useState(() => source?.policy_id ?? '');
  const [selectedVersion, setSelectedVersion] = useState<number | null>(
    () => source?.policy_version ?? null,
  );
  const [driftPolicy, setDriftPolicy] = useState<DriftPolicy>(() => source?.drift_policy ?? 'warn');
  const [preRunFreshnessEnabled, setPreRunFreshnessEnabled] = useState<boolean>(
    () => source?.pre_run_freshness_check_enabled ?? true,
  );
  const [preRunFreshnessLimitSecs, setPreRunFreshnessLimitSecs] = useState<number>(
    () => source?.pre_run_freshness_limit_secs ?? DEFAULT_PRE_RUN_FRESHNESS_LIMIT_SECS,
  );
  const [backfillNewColumns, setBackfillNewColumns] = useState<boolean>(() =>
    Boolean(source?.backfill_new_columns),
  );
  const [initialDeadLetterPolicy] = useState<DeadLetterPolicyDraft>(() =>
    createDeadLetterPolicyDraft(source?.dead_letter_policy),
  );
  const [deadLetterPolicy, setDeadLetterPolicy] = useState<DeadLetterPolicyDraft>(
    () => initialDeadLetterPolicy,
  );
  const deadLetterValidation = useMemo(
    () => validateDeadLetterPolicyDraft(deadLetterPolicy),
    [deadLetterPolicy],
  );
  const deadLetterPolicyChanged = !areDeadLetterPolicyDraftsEqual(
    deadLetterPolicy,
    initialDeadLetterPolicy,
  );
  const [nameError, setNameError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const {
    scheduleRows,
    setScheduleRows,
    expandedScheduleKey,
    setExpandedScheduleKey,
    initialSerializedSchedules,
    currentSerializedSchedules,
    rowEvaluations,
    firstInvalidRow,
    isScheduleInvalid,
    hasAnyScheduledRow,
    handleUpdateScheduleRow,
    handleAddScheduleRow,
    handleRemoveScheduleRow,
  } = useScheduleRowDrafts({
    pipeline: source,
    initialOptions: { emptyMode: 'manual', forceEnabled: false },
    newRowEnabled: (serialized) => serialized.some((entry) => entry.enabled),
    onMutate: () => setError(null),
  });
  const [namingModeOverride, setNamingModeOverride] = useState<
    DestinationNamingDraft['mode'] | null
  >(() => source?.destination_namespace_mode ?? null);
  const [hasExplicitNamingMode, setHasExplicitNamingMode] = useState(false);
  const [namingFormat, setNamingFormat] = useState(
    () => source?.destination_namespace_format ?? '',
  );
  const [tablePrefix, setTablePrefix] = useState(() => source?.destination_table_prefix ?? '');
  const [includeMetadataColumns, setIncludeMetadataColumns] = useState(() =>
    Boolean(source?.include_destination_metadata_columns),
  );
  const [linkToParent, setLinkToParent] = useState(false);
  const { tagIds, setTagIds, removedDeletedTagCount, dismissRemovedDeletedTagNotice } =
    useReconciledPipelineTagIds({
      initialTagIds: (source?.tags ?? []).map((t) => t.id),
      workspaceTags,
      workspaceTagsReady,
    });

  const availablePolicies = policies.filter(
    (p) => !p.archived_at || (source !== null && p.id === source.policy_id),
  );
  const selectedPolicy = availablePolicies.find((p) => p.id === policyId) ?? null;
  const approvedVersionsQuery = usePolicyVersionSummaries(policyId || null, 'approved');
  const approvedVersions = approvedVersionsQuery.data ?? [];
  const effectiveVersion =
    selectedVersion !== null && approvedVersions.some((v) => v.version === selectedVersion)
      ? selectedVersion
      : (approvedVersions[0]?.version ??
        (source && policyId === source.policy_id ? source.policy_version : null));
  const effectiveSinkId = selectedPolicy?.sink_id ?? source?.sink_id ?? null;
  const selectedSink = sinks.find((s) => s.id === effectiveSinkId) ?? null;
  const selectedSinkKind = sinkKindFromRecord(selectedSink);
  const effectiveNamingMode = namingModeOverride ?? defaultNamespaceModeForSink(selectedSink);
  const namingDraft: DestinationNamingDraft = useMemo(
    () => ({
      mode: effectiveNamingMode,
      format: namingFormat,
      tablePrefix,
    }),
    [effectiveNamingMode, namingFormat, tablePrefix],
  );
  const {
    policyVersionQuery,
    siblingPolicyTables,
    policyTables,
    policyTablesByKey,
    namingValidation,
    onRetry: onNamingRetry,
    isRetrying: isNamingRetrying,
  } = usePipelineNamingPolicyTables({
    policyId: policyId || null,
    policyVersion: effectiveVersion,
    sinkId: effectiveSinkId,
    selectedSink,
    allPipelines,
    namingDraft,
  });

  const hasAnyEnabledSchedule = currentSerializedSchedules.some((entry) => entry.enabled);
  const allSchedulesUniformEnabled =
    currentSerializedSchedules.length === 0 ||
    currentSerializedSchedules.every((entry) => entry.enabled === hasAnyEnabledSchedule);
  const scheduleSpecsChanged = !areScheduleInputsEqual(
    initialSerializedSchedules,
    currentSerializedSchedules,
    { ignoreEnabled: true },
  );

  if (!source) return null;

  const effectiveTargetMode: TargetMode = selectedPolicy?.target_mode ?? source.target_mode;

  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (clonePipeline.isPending) return;
    if (isScheduleInvalid && firstInvalidRow && expandedScheduleKey !== firstInvalidRow.row.key) {
      flushSync(() => {
        setExpandedScheduleKey(firstInvalidRow.row.key);
      });
    }
    if (
      !validatePipelineFormSubmission({
        name,
        setNameError,
        nameFieldId: 'clone-pipeline-name',
        isCronInvalid: isScheduleInvalid,
        cronFieldId: firstInvalidRow
          ? firstInvalidRow.row.mode === 'scheduled'
            ? `clone-pipeline-schedule-preset-${firstInvalidRow.row.key}`
            : `clone-pipeline-schedule-cron-${firstInvalidRow.row.key}`
          : 'clone-pipeline-schedule-cron',
        namingValidation,
        namingFormatFieldId: 'clone-pipeline-namespace-format',
        namingPrefixFieldId: 'clone-pipeline-table-prefix',
      })
    ) {
      return;
    }
    if (deadLetterValidation.error) {
      const targetId = getFirstDeadLetterErrorFieldId('clone-pipeline', deadLetterValidation);
      if (targetId) focusFieldById(targetId);
      return;
    }
    if (
      policiesQuery.isLoading ||
      policiesQuery.error ||
      approvedVersionsQuery.isLoading ||
      approvedVersionsQuery.error ||
      effectiveVersion === null
    ) {
      return;
    }
    setError(null);
    const shouldSendSchedules = scheduleSpecsChanged || !allSchedulesUniformEnabled;
    clonePipeline.mutate(
      {
        sourcePipelineId: source.id,
        body: {
          name: name.trim(),
          policy_id: selectedPolicy?.id ?? source.policy_id,
          policy_version: effectiveVersion,
          connection_id: selectedPolicy?.connection_id ?? source.connection_id,
          sink_id: selectedPolicy?.sink_id ?? source.sink_id,
          target_mode: effectiveTargetMode,
          drift_policy: driftPolicy,
          pre_run_freshness_check_enabled: preRunFreshnessEnabled,
          pre_run_freshness_limit_secs: preRunFreshnessLimitSecs,
          backfill_new_columns: backfillNewColumns,
          ...(shouldSendSchedules ? { schedules: currentSerializedSchedules } : {}),
          schedule_enabled: hasAnyEnabledSchedule,
          ...(deadLetterPolicyChanged || deadLetterPolicy.mode === 'quarantine_continue'
            ? {
                dead_letter_policy: serializeDeadLetterPolicy(
                  deadLetterPolicy,
                  deadLetterValidation,
                ),
              }
            : {}),
          destination_namespace_mode: effectiveNamingMode ?? undefined,
          destination_namespace_format:
            effectiveNamingMode === 'custom' ? namingDraft.format.trim() || null : null,
          destination_table_prefix: namingDraft.tablePrefix.trim() || null,
          include_destination_metadata_columns: includeMetadataColumns,
          tag_ids: tagIds,
          link_to_parent: linkToParent,
        },
      },
      {
        onSuccess: onCloned,
        onError: (err) => setError(errorMessage(err)),
      },
    );
  };

  return (
    <ModalDialog
      open={source !== null}
      onClose={onClose}
      labelledBy="clone-pipeline-title"
      returnFocusRef={returnFocusRef}
      preventClose={clonePipeline.isPending}
      className="w-full max-w-2xl rounded-xl border border-slate-200 bg-white shadow-xl"
      header={
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="min-w-0">
            <Heading level="dialog" id="clone-pipeline-title">
              Clone Pipeline
            </Heading>
            <p className="mt-0.5 text-xs text-slate-600">
              Duplicate <span className="font-mono font-semibold">{source.name}</span> with optional
              overrides.
            </p>
          </div>
          <button
            type="button"
            disabled={clonePipeline.isPending}
            onClick={onClose}
            aria-label="Close clone pipeline dialog"
            className="shrink-0 rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 disabled:opacity-50"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      }
      formProps={{
        onSubmit: handleSubmit,
        noValidate: true,
      }}
      bodyClassName="px-5 py-4 space-y-4 text-xs"
      footer={
        <div className="flex items-center justify-end gap-2 border-t border-slate-200 px-5 py-3.5">
          <OutlinedButton type="button" disabled={clonePipeline.isPending} onClick={onClose}>
            Cancel
          </OutlinedButton>
          <ActionButton
            type="submit"
            disabled={
              !name.trim() ||
              policiesQuery.isLoading ||
              Boolean(policiesQuery.error) ||
              approvedVersionsQuery.isLoading ||
              Boolean(approvedVersionsQuery.error) ||
              effectiveVersion === null ||
              isScheduleInvalid ||
              Boolean(deadLetterValidation.error) ||
              !namingValidation.isValid
            }
            pending={clonePipeline.isPending}
            preserveFocusWhenPending
            pendingLabel="Cloning…"
          >
            Clone Pipeline
          </ActionButton>
        </div>
      }
    >
      {policiesQuery.error && (
        <QueryErrorBanner
          error={policiesQuery.error}
          title="Unable to load policies."
          onRetry={() => void policiesQuery.refetch()}
          isRetrying={policiesQuery.isFetching}
        />
      )}
      {approvedVersionsQuery.error && (
        <QueryErrorBanner
          error={approvedVersionsQuery.error}
          title="Unable to load approved versions."
          onRetry={() => void approvedVersionsQuery.refetch()}
          isRetrying={approvedVersionsQuery.isFetching}
        />
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <FormField
          id="clone-pipeline-name"
          label="New pipeline name"
          error={nameError}
          className="sm:col-span-2"
          labelClassName="font-medium text-slate-700"
        >
          {(fieldProps) => (
            <TextInput
              {...fieldProps}
              required
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setNameError(null);
                setError(null);
              }}
              className="w-full rounded-md px-2.5 py-1.5"
            />
          )}
        </FormField>

        <label className="block">
          <span className="font-medium text-slate-700">Policy</span>
          <Select
            value={
              policiesQuery.isLoading || policiesQuery.error || availablePolicies.length === 0
                ? ''
                : policyId
            }
            disabled={
              policiesQuery.isLoading ||
              Boolean(policiesQuery.error) ||
              availablePolicies.length === 0
            }
            onChange={(e) => {
              const nextId = e.target.value;
              const nextPolicy = availablePolicies.find((p) => p.id === nextId) ?? null;
              const nextSinkId = nextPolicy?.sink_id ?? source.sink_id ?? null;
              const nextSink = sinks.find((s) => s.id === nextSinkId) ?? null;
              const nextSinkKind = sinkKindFromRecord(nextSink);
              if (
                nextSinkKind !== null &&
                selectedSinkKind !== nextSinkKind &&
                !hasExplicitNamingMode &&
                namingModeOverride !== 'custom'
              ) {
                setNamingModeOverride(null);
              }
              setPolicyId(nextId);
              setSelectedVersion(null);
              setError(null);
            }}
            className="mt-1 w-full rounded-md px-2.5 py-1.5"
          >
            {policiesQuery.isLoading ? (
              <option value="">Loading policies…</option>
            ) : policiesQuery.error ? (
              <option value="">Unable to load policies</option>
            ) : availablePolicies.length === 0 ? (
              <option value="">No policies available</option>
            ) : (
              availablePolicies.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))
            )}
          </Select>
        </label>

        <label className="block">
          <span className="font-medium text-slate-700">Policy version (approved)</span>
          <Select
            value={
              approvedVersionsQuery.isLoading || approvedVersionsQuery.error
                ? ''
                : effectiveVersion !== null
                  ? String(effectiveVersion)
                  : ''
            }
            disabled={
              approvedVersionsQuery.isLoading ||
              Boolean(approvedVersionsQuery.error) ||
              effectiveVersion === null
            }
            onChange={(e) => {
              const parsed = Number.parseInt(e.target.value, 10);
              if (Number.isFinite(parsed)) setSelectedVersion(parsed);
            }}
            className="mt-1 w-full rounded-md px-2.5 py-1.5"
          >
            {approvedVersionsQuery.isLoading ? (
              <option value="">Loading approved versions…</option>
            ) : approvedVersionsQuery.error ? (
              <option value="">Unable to load approved versions</option>
            ) : approvedVersions.length === 0 ? (
              <option value="">No approved versions</option>
            ) : (
              approvedVersions.map((pv) => (
                <option key={pv.id} value={String(pv.version)}>
                  v{pv.version} (Approved)
                </option>
              ))
            )}
          </Select>
        </label>

        <div className="sm:col-span-2 flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs text-slate-700">
          <Checkbox
            id="clone-pipeline-link-parent"
            checked={linkToParent}
            onChange={(e) => setLinkToParent(e.target.checked)}
            className="mt-0.5"
          />
          <label htmlFor="clone-pipeline-link-parent" className="cursor-pointer">
            <span className="block font-medium text-slate-800">
              Link to parent pipeline ({source.name})
            </span>
            <span className="block text-[11px] text-slate-600">
              Track lineage to this parent pipeline and surface alerts when its parent policy has a
              newer approved version.
            </span>
          </label>
        </div>

        {(source.max_concurrent_partitions != null ||
          source.memory_limit_bytes != null ||
          source.run_timeout_secs != null ||
          source.partition_timeout_secs != null ||
          source.stall_timeout_secs != null) && (
          <div
            data-testid="clone-pipeline-inherited-limits"
            className="sm:col-span-2 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs text-emerald-900 space-y-1"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-bold uppercase tracking-wide text-emerald-900">
                Inherited execution limits
              </span>
              <span className="font-mono text-[11px] font-medium text-emerald-800">
                {formatExecutionLimitsPreview(
                  source.max_concurrent_partitions ?? null,
                  source.memory_limit_bytes != null
                    ? bytesToPipelineMemoryMib(source.memory_limit_bytes)
                    : null,
                  source.run_timeout_secs ?? null,
                  source.partition_timeout_secs ?? null,
                  source.stall_timeout_secs ?? null,
                )}
              </span>
            </div>
            <p className="text-[11px] text-emerald-800">
              Execution limits are copied from{' '}
              <span className="font-mono font-medium">{source.name}</span> and can be adjusted or
              cleared in Edit Pipeline after cloning.
            </p>
          </div>
        )}

        <ReadOnlyTargetModeField targetMode={effectiveTargetMode} />

        <label className="block">
          <span className="font-medium text-slate-700">Schema-drift gate</span>
          <Select
            value={driftPolicy}
            onChange={(e) => setDriftPolicy(e.target.value as DriftPolicy)}
            className="mt-1 w-full rounded-md px-2.5 py-1.5"
          >
            <option value="warn">Warn only</option>
            <option value="block_breaking">Block breaking</option>
            <option value="block_all">Block all</option>
          </Select>
        </label>

        <div className="sm:col-span-2">
          <MultiScheduleListEditor
            idPrefix="clone-pipeline-schedule"
            rows={scheduleRows}
            rowEvaluations={rowEvaluations}
            expandedKey={expandedScheduleKey}
            onExpandedKeyChange={setExpandedScheduleKey}
            onUpdateRow={handleUpdateScheduleRow}
            onAddRow={handleAddScheduleRow}
            onRemoveRow={handleRemoveScheduleRow}
            disabled={clonePipeline.isPending}
          />
        </div>

        <div className="sm:col-span-2">
          <PreRunFreshnessFields
            idPrefix="clone-pipeline"
            isScheduled={hasAnyScheduledRow}
            enabled={preRunFreshnessEnabled}
            limitSecs={preRunFreshnessLimitSecs}
            onEnabledChange={setPreRunFreshnessEnabled}
            onLimitSecsChange={setPreRunFreshnessLimitSecs}
          />
        </div>

        <div className="sm:col-span-2">
          <BackfillNewColumnsField
            idPrefix="clone-pipeline"
            enabled={backfillNewColumns}
            disabled={clonePipeline.isPending}
            onEnabledChange={(next) => {
              setBackfillNewColumns(next);
              setError(null);
            }}
          />
        </div>

        <div className="sm:col-span-2">
          <PipelineDeadLetterPolicySection
            idPrefix="clone-pipeline"
            testId="clone-pipeline-dead-letter-policy"
            draft={deadLetterPolicy}
            validation={deadLetterValidation}
            disabled={clonePipeline.isPending}
            onChange={(patch) => {
              setDeadLetterPolicy((prev) => ({ ...prev, ...patch }));
              setError(null);
            }}
          />
        </div>

        <div className="sm:col-span-2">
          <LazyInlineSection
            loader={DestinationNamingSection}
            title="Unable to load Destination Naming."
            loadingLabel="Loading destination naming options…"
            headingLevel="h3"
          >
            <DestinationNamingSection
              idPrefix="clone-pipeline"
              sink={selectedSink}
              expectedSinkId={effectiveSinkId}
              isSinkLoading={sinksQuery.isLoading}
              sinkError={sinksQuery.error}
              tables={policyTables}
              draft={namingDraft}
              onChange={(next) => {
                if (next.mode !== effectiveNamingMode) {
                  setNamingModeOverride(next.mode);
                  setHasExplicitNamingMode(true);
                }
                setNamingFormat(next.format);
                setTablePrefix(next.tablePrefix);
                setError(null);
              }}
              includeMetadataColumns={includeMetadataColumns}
              onIncludeMetadataColumnsChange={(next) => {
                setIncludeMetadataColumns(next);
                setError(null);
              }}
              otherPipelines={allPipelines}
              isPipelinesLoading={pipelinesQuery.isLoading}
              pipelinesError={pipelinesQuery.error}
              policyTablesByKey={policyTablesByKey}
              isTablesLoading={
                Boolean(policyId) &&
                (approvedVersionsQuery.isLoading ||
                  (effectiveVersion !== null && policyVersionQuery.isLoading))
              }
              tablesError={policyVersionQuery.error}
              isSiblingTablesLoading={siblingPolicyTables.isLoading}
              siblingTablesError={siblingPolicyTables.error}
              onRetry={() => {
                if (sinksQuery.error) void sinksQuery.refetch();
                if (pipelinesQuery.error) void pipelinesQuery.refetch();
                onNamingRetry();
              }}
              isRetrying={sinksQuery.isFetching || pipelinesQuery.isFetching || isNamingRetrying}
              disabled={clonePipeline.isPending}
            />
          </LazyInlineSection>
        </div>

        <div className="sm:col-span-2">
          <PipelineTagSelector
            idPrefix="clone-pipeline"
            tags={workspaceTags}
            selectedTagIds={tagIds}
            onChange={setTagIds}
            onOpenManage={onOpenManageTags}
            disabled={clonePipeline.isPending}
            removedDeletedTagCount={removedDeletedTagCount}
            onDismissRemovedDeletedTagNotice={dismissRemovedDeletedTagNotice}
          />
        </div>

        <div className="flex items-start gap-2 sm:col-span-2">
          <input
            id="clone-pipeline-schedule-enabled"
            type="checkbox"
            checked={hasAnyEnabledSchedule}
            disabled={currentSerializedSchedules.length === 0 || clonePipeline.isPending}
            onChange={(e) => {
              const nextEnabled = e.target.checked;
              setScheduleRows((prev) => prev.map((row) => ({ ...row, enabled: nextEnabled })));
              setError(null);
            }}
            className="mt-0.5 h-4 w-4 rounded border border-outline accent-indigo-600 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 disabled:opacity-50"
          />
          <label htmlFor="clone-pipeline-schedule-enabled" className="text-slate-700">
            <strong className="font-medium text-slate-900">Enable schedule immediately</strong>
            <span className="block text-[11px] text-slate-600">
              Cloned pipelines start paused by default to prevent accidental automated runs.
            </span>
          </label>
        </div>
      </div>

      <FormErrorSummary error={error} />
    </ModalDialog>
  );
}
