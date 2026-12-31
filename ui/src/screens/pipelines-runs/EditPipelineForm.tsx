import { useCallback, useEffect, useMemo, useRef, useState, type SubmitEvent } from 'react';
import { flushSync } from 'react-dom';
import { TriangleExclamationPoint } from 'lucide-react';
import { errorMessage } from '../../api/client';
import {
  PipelineTagSelector,
  useReconciledPipelineTagIds,
} from '../../components/PipelineTagControls';
import type { OnlineWorkerMemorySummary } from '../../lib/workerMemory';
import {
  useConnections,
  usePipelines,
  usePolicyVersion,
  usePolicyVersionSummaries,
  useSinks,
  useSystemWorkers,
  useUpdatePipeline,
} from '../../api/hooks';
import type { DriftPolicy, Pipeline } from '../../api/types';
import {
  ActionButton,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  Select,
  TextInput,
  focusFieldById,
} from '../../components/FormControls';
import { LazyInlineSection } from '../../components/LazyInlineSection';
import {
  PipelineZoneMismatchWarning,
  WorkerZoneSelector,
} from '../../components/WorkerZoneSelector';
import { normalizeWorkerZoneOrNull, validateWorkerZone } from '../../lib/workerZone';
import {
  draftsToPostJobScriptInputs,
  postJobScriptsToDrafts,
  refreshPostJobScriptsValidation,
  validatePostJobScripts,
  type PostJobScriptDraft,
  type PostJobScriptFocusRequest,
  type PostJobScriptsValidationResult,
} from '../../lib/postJobScriptsForm';
import { sinkKindFromRecord, type DestinationNamingDraft } from '../../lib/destinationNaming';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { sameStringSet, type RegisterDirtyGuard } from '../../lib/dirtyGuard';
import {
  areDeadLetterPolicyDraftsEqual,
  areScheduleInputsEqual,
  BackfillNewColumnsField,
  ClearSchedulesConfirmation,
  computeIncrementalBackfillPreview,
  createDeadLetterPolicyDraft,
  createExecutionLimitsDraft,
  DestinationNamingSection,
  DRIFT_POLICY_OPTIONS,
  EMPTY_PIPELINES,
  evaluateScheduleRows,
  getFirstDeadLetterErrorFieldId,
  MultiScheduleListEditor,
  PipelineDeadLetterPolicySection,
  PipelineExecutionLimitsSection,
  PostJobScriptsEditor,
  PreRunFreshnessFields,
  ReadOnlyTargetModeField,
  serializeDeadLetterPolicy,
  sinkConfiguredClickHouseDatabase,
  usePipelineNamingPolicyTables,
  useScheduleRowDrafts,
  validateDeadLetterPolicyDraft,
  validateExecutionLimitsDraft,
  validatePipelineFormSubmission,
  type DeadLetterPolicyDraft,
  type ExecutionLimitsDraft,
} from './pipelineFormShared';

function arePostJobScriptDraftsEqual(
  a: readonly PostJobScriptDraft[],
  b: readonly PostJobScriptDraft[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (!left || !right) return false;
    if (
      left.id !== right.id ||
      left.name !== right.name ||
      left.sql !== right.sql ||
      left.enabled !== right.enabled ||
      left.timeout_secs !== right.timeout_secs ||
      left.on_failure !== right.on_failure
    ) {
      return false;
    }
  }
  return true;
}

export function EditPipelineForm({
  pipeline,
  workerMemory,
  onRetryWorkerMemory,
  isRetryingWorkerMemory,
  workspaceTags,
  workspaceTagsReady,
  focusDeadLetterNonce = null,
  onOpenManageTags,
  onRegisterDirtyGuard,
  onDone,
}: {
  pipeline: Pipeline;
  workerMemory: OnlineWorkerMemorySummary;
  onRetryWorkerMemory: () => void;
  isRetryingWorkerMemory: boolean;
  workspaceTags: readonly Pipeline['tags'][number][];
  workspaceTagsReady: boolean;
  focusDeadLetterNonce?: number | null;
  onOpenManageTags?: (returnFocusTo?: HTMLElement | null) => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onDone: () => void;
}) {
  const update = useUpdatePipeline();
  const approvedVersionsQuery = usePolicyVersionSummaries(pipeline.policy_id, 'approved');
  const approvedVersions = approvedVersionsQuery.data ?? [];
  const connectionsQuery = useConnections();
  const connections = connectionsQuery.data ?? [];
  const sinksQuery = useSinks();
  const sinks = sinksQuery.data ?? [];
  const workersQuery = useSystemWorkers();
  const workers = workersQuery.data ?? [];
  const pipelinesQuery = usePipelines();
  const allPipelines = pipelinesQuery.data ?? EMPTY_PIPELINES;

  const [initialBaseline] = useState(() => ({
    name: pipeline.name,
    policyVersion: pipeline.policy_version,
    driftPolicy: pipeline.drift_policy,
    preRunFreshnessEnabled: pipeline.pre_run_freshness_check_enabled,
    preRunFreshnessLimitSecs: pipeline.pre_run_freshness_limit_secs,
    backfillNewColumns: Boolean(pipeline.backfill_new_columns),
    workerZone: normalizeWorkerZoneOrNull(pipeline.worker_zone),
    executionLimits: createExecutionLimitsDraft(pipeline),
    deadLetterPolicy: createDeadLetterPolicyDraft(pipeline.dead_letter_policy),
    namingDraft: {
      mode: pipeline.destination_namespace_mode ?? 'destination_defined',
      format: pipeline.destination_namespace_format ?? '',
      tablePrefix: pipeline.destination_table_prefix ?? '',
    } satisfies DestinationNamingDraft,
    includeMetadataColumns: Boolean(pipeline.include_destination_metadata_columns),
    postJobScripts: postJobScriptsToDrafts(pipeline.post_job_scripts ?? []),
    tagIds: (pipeline.tags ?? []).map((t) => t.id),
  }));

  const [name, setName] = useState(initialBaseline.name);
  const [policyVersion, setPolicyVersion] = useState<number>(initialBaseline.policyVersion);
  const [driftPolicy, setDriftPolicy] = useState<DriftPolicy>(initialBaseline.driftPolicy);
  const [preRunFreshnessEnabled, setPreRunFreshnessEnabled] = useState<boolean>(
    initialBaseline.preRunFreshnessEnabled,
  );
  const [preRunFreshnessLimitSecs, setPreRunFreshnessLimitSecs] = useState<number>(
    initialBaseline.preRunFreshnessLimitSecs,
  );
  const [backfillNewColumns, setBackfillNewColumns] = useState<boolean>(
    initialBaseline.backfillNewColumns,
  );
  const [workerZone, setWorkerZone] = useState<string | null>(initialBaseline.workerZone);
  const workerZoneValidation = useMemo(() => validateWorkerZone(workerZone ?? ''), [workerZone]);
  const workerZoneError = workerZoneValidation.ok ? null : workerZoneValidation.error;
  const [executionLimits, setExecutionLimits] = useState<ExecutionLimitsDraft>(
    () => initialBaseline.executionLimits,
  );
  const [deadLetterPolicy, setDeadLetterPolicy] = useState<DeadLetterPolicyDraft>(
    () => initialBaseline.deadLetterPolicy,
  );
  const deadLetterSectionRef = useRef<HTMLDivElement | null>(null);
  const [confirmClearSchedules, setConfirmClearSchedules] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const {
    scheduleRows,
    expandedScheduleKey,
    setExpandedScheduleKey,
    initialSerializedSchedules,
    currentSerializedSchedules,
    rowEvaluations,
    firstInvalidRow,
    scheduleCountError,
    activeConfigurationCount,
    isScheduleInvalid,
    hasAnyScheduledRow,
    hasScheduleDraftChanges,
    handleUpdateScheduleRow,
    handleAddScheduleRow,
    handleRemoveScheduleRow,
  } = useScheduleRowDrafts({
    pipeline,
    initialOptions: { emptyMode: 'manual' },
    onAdd: () => setConfirmClearSchedules(false),
    onRemove: (nextRows) => {
      if (evaluateScheduleRows(nextRows).activeConfigurationCount > 0) {
        setConfirmClearSchedules(false);
      }
    },
    onMutate: () => setError(null),
  });
  const initialScheduleCount = initialSerializedSchedules.length;
  const [namingDraft, setNamingDraft] = useState<DestinationNamingDraft>(
    () => initialBaseline.namingDraft,
  );
  const [includeMetadataColumns, setIncludeMetadataColumns] = useState<boolean>(
    () => initialBaseline.includeMetadataColumns,
  );
  const [postJobScripts, setPostJobScripts] = useState<PostJobScriptDraft[]>(
    () => initialBaseline.postJobScripts,
  );
  const { tagIds, setTagIds, removedDeletedTagCount, dismissRemovedDeletedTagNotice } =
    useReconciledPipelineTagIds({
      initialTagIds: initialBaseline.tagIds,
      workspaceTags,
      workspaceTagsReady,
    });
  const [postJobValidation, setPostJobValidation] = useState<PostJobScriptsValidationResult | null>(
    null,
  );
  const [postJobFocusRequest, setPostJobFocusRequest] = useState<PostJobScriptFocusRequest | null>(
    null,
  );

  const selectedConnection = connections.find((c) => c.id === pipeline.connection_id) ?? null;
  const selectedSink = sinks.find((s) => s.id === pipeline.sink_id) ?? null;
  const {
    policyVersionQuery,
    siblingPolicyTables,
    policyTables,
    policyTablesByKey,
    namingValidation,
    onRetry: onNamingRetry,
    isRetrying: isNamingRetrying,
  } = usePipelineNamingPolicyTables({
    policyId: pipeline.policy_id,
    policyVersion,
    sinkId: pipeline.sink_id,
    selectedSink,
    allPipelines,
    namingDraft,
    excludePipelineId: pipeline.id,
  });

  const shouldComparePolicyVersions = backfillNewColumns && policyVersion > pipeline.policy_version;
  const baselinePolicyVersionQuery = usePolicyVersion(
    pipeline.policy_id,
    shouldComparePolicyVersions ? pipeline.policy_version : null,
  );
  const backfillPreviewError = shouldComparePolicyVersions
    ? (baselinePolicyVersionQuery.error ?? policyVersionQuery.error ?? null)
    : null;
  const isBackfillPreviewLoading =
    shouldComparePolicyVersions &&
    !backfillPreviewError &&
    (baselinePolicyVersionQuery.isPending || policyVersionQuery.isPending);
  const isBackfillPreviewBlocked =
    shouldComparePolicyVersions && (isBackfillPreviewLoading || Boolean(backfillPreviewError));
  const isRetryingBackfillPreview =
    shouldComparePolicyVersions &&
    (baselinePolicyVersionQuery.isFetching || policyVersionQuery.isFetching);
  const handleRetryBackfillPreview = useCallback(() => {
    if (baselinePolicyVersionQuery.error) void baselinePolicyVersionQuery.refetch();
    if (policyVersionQuery.error) void policyVersionQuery.refetch();
  }, [baselinePolicyVersionQuery, policyVersionQuery]);
  const backfillPreview = useMemo(() => {
    if (!shouldComparePolicyVersions) return null;
    return computeIncrementalBackfillPreview(
      pipeline.policy_version,
      policyVersion,
      baselinePolicyVersionQuery.data?.version.definition,
      policyVersionQuery.data?.version.definition,
    );
  }, [
    shouldComparePolicyVersions,
    pipeline.policy_version,
    policyVersion,
    baselinePolicyVersionQuery.data?.version.definition,
    policyVersionQuery.data?.version.definition,
  ]);

  const isApprovedVersionsReady = !approvedVersionsQuery.isLoading && !approvedVersionsQuery.error;
  const approvedVersionOptions = approvedVersions.map((pv) => ({
    id: pv.id,
    version: pv.version,
    isApproved: true,
  }));
  const versionOptions = approvedVersions.some((pv) => pv.version === pipeline.policy_version)
    ? approvedVersionOptions
    : [
        ...approvedVersionOptions,
        {
          id: `${pipeline.policy_id}-v${pipeline.policy_version}`,
          version: pipeline.policy_version,
          isApproved: false,
        },
      ];
  const isSelectedVersionApproved =
    !isApprovedVersionsReady || approvedVersions.some((pv) => pv.version === policyVersion);
  const policyVersionWarningId = `edit-pipeline-policy-version-warning-${pipeline.id}`;

  const schedulesChanged = !areScheduleInputsEqual(
    initialSerializedSchedules,
    currentSerializedSchedules,
  );
  const requiresClearConfirmation = initialScheduleCount > 1 && activeConfigurationCount === 0;

  const reconciledInitialTagIds = useMemo(() => {
    if (!workspaceTagsReady || initialBaseline.tagIds.length === 0) return initialBaseline.tagIds;
    const validIds = new Set(workspaceTags.map((tag) => tag.id));
    return initialBaseline.tagIds.filter((id) => validIds.has(id));
  }, [initialBaseline.tagIds, workspaceTags, workspaceTagsReady]);

  const executionLimitsValidation = useMemo(
    () =>
      validateExecutionLimitsDraft(
        executionLimits,
        pipeline.memory_limit_bytes ?? null,
        pipeline.run_timeout_secs ?? null,
      ),
    [executionLimits, pipeline.memory_limit_bytes, pipeline.run_timeout_secs],
  );
  const deadLetterValidation = useMemo(
    () => validateDeadLetterPolicyDraft(deadLetterPolicy),
    [deadLetterPolicy],
  );
  const deadLetterPolicyChanged = !areDeadLetterPolicyDraftsEqual(
    deadLetterPolicy,
    initialBaseline.deadLetterPolicy,
  );
  const editFormErrorSummaryId = `edit-pipeline-error-summary-${pipeline.id}`;

  useEffect(() => {
    if (focusDeadLetterNonce === null) return;
    const node = deadLetterSectionRef.current;
    if (!node) return;
    if (typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    node.focus({ preventScroll: true });
  }, [focusDeadLetterNonce]);

  const isDirty =
    name !== initialBaseline.name ||
    policyVersion !== initialBaseline.policyVersion ||
    driftPolicy !== initialBaseline.driftPolicy ||
    preRunFreshnessEnabled !== initialBaseline.preRunFreshnessEnabled ||
    preRunFreshnessLimitSecs !== initialBaseline.preRunFreshnessLimitSecs ||
    backfillNewColumns !== initialBaseline.backfillNewColumns ||
    !workerZoneValidation.ok ||
    workerZoneValidation.value !== initialBaseline.workerZone ||
    executionLimits.maxConcurrentInput !== initialBaseline.executionLimits.maxConcurrentInput ||
    executionLimits.memoryBudgetMibInput !== initialBaseline.executionLimits.memoryBudgetMibInput ||
    executionLimits.runTimeoutMinsInput !== initialBaseline.executionLimits.runTimeoutMinsInput ||
    executionLimits.partitionTimeoutSecsInput !==
      initialBaseline.executionLimits.partitionTimeoutSecsInput ||
    executionLimits.stallTimeoutSecsInput !==
      initialBaseline.executionLimits.stallTimeoutSecsInput ||
    deadLetterPolicyChanged ||
    schedulesChanged ||
    hasScheduleDraftChanges ||
    namingDraft.mode !== initialBaseline.namingDraft.mode ||
    namingDraft.format !== initialBaseline.namingDraft.format ||
    namingDraft.tablePrefix !== initialBaseline.namingDraft.tablePrefix ||
    includeMetadataColumns !== initialBaseline.includeMetadataColumns ||
    !arePostJobScriptDraftsEqual(postJobScripts, initialBaseline.postJobScripts) ||
    !sameStringSet(tagIds, reconciledInitialTagIds);

  const postJobScriptsValid = useMemo(
    () => validatePostJobScripts(postJobScripts).isValid,
    [postJobScripts],
  );

  let saveDisabledReason: string | undefined;
  if (approvedVersionsQuery.isLoading) {
    saveDisabledReason = 'Loading approved policy versions…';
  } else if (approvedVersionsQuery.error) {
    saveDisabledReason = 'Approved policy versions failed to load.';
  } else if (!isSelectedVersionApproved) {
    saveDisabledReason = 'Select an approved policy version before saving.';
  } else if (isBackfillPreviewLoading) {
    saveDisabledReason = 'Checking incremental table backfill impact…';
  } else if (backfillPreviewError) {
    saveDisabledReason =
      'Backfill preview failed to load. Retry or disable Backfill new columns before saving.';
  } else if (!name.trim()) {
    saveDisabledReason = 'Pipeline name is required.';
  } else if (isScheduleInvalid) {
    saveDisabledReason = 'Fix invalid schedule settings before saving.';
  } else if (requiresClearConfirmation && !confirmClearSchedules) {
    saveDisabledReason = 'Confirm clearing all schedules before saving.';
  } else if (workerZoneError) {
    saveDisabledReason = workerZoneError;
  } else if (executionLimitsValidation.error) {
    saveDisabledReason = executionLimitsValidation.error;
  } else if (deadLetterValidation.error) {
    saveDisabledReason = deadLetterValidation.error;
  } else if (!namingValidation.isValid) {
    saveDisabledReason = 'Fix destination naming validation errors before saving.';
  } else if (!postJobScriptsValid) {
    saveDisabledReason = 'Fix post-job script validation errors before saving.';
  }
  const canSaveForGuard = saveDisabledReason === undefined;

  const persistChanges = useCallback(async () => {
    const idPrefix = `edit-pipeline-${pipeline.id}`;
    if (isScheduleInvalid && firstInvalidRow && expandedScheduleKey !== firstInvalidRow.row.key) {
      flushSync(() => {
        setExpandedScheduleKey(firstInvalidRow.row.key);
      });
    }
    if (
      !validatePipelineFormSubmission({
        name,
        setNameError,
        nameFieldId: `edit-pipeline-name-${pipeline.id}`,
        isCronInvalid: isScheduleInvalid,
        cronFieldId: firstInvalidRow
          ? firstInvalidRow.row.mode === 'scheduled'
            ? `edit-pipeline-schedule-preset-${pipeline.id}-${firstInvalidRow.row.key}`
            : `edit-pipeline-schedule-cron-${pipeline.id}-${firstInvalidRow.row.key}`
          : `edit-pipeline-schedule-cron-${pipeline.id}`,
        namingValidation,
        namingFormatFieldId: `${idPrefix}-namespace-format`,
        namingPrefixFieldId: `${idPrefix}-table-prefix`,
        postJob: {
          scripts: postJobScripts,
          idPrefix,
          setValidation: setPostJobValidation,
          setFocusRequest: setPostJobFocusRequest,
        },
      })
    ) {
      throw new Error(saveDisabledReason ?? 'Fix validation errors before saving.');
    }
    if (!workerZoneValidation.ok) {
      focusFieldById(`edit-pipeline-worker-zone-${pipeline.id}-custom`);
      throw new Error(workerZoneValidation.error);
    }
    if (executionLimitsValidation.error) {
      const targetId = executionLimitsValidation.maxConcurrentInvalid
        ? `${idPrefix}-max-concurrent`
        : executionLimitsValidation.memoryBudgetInvalid
          ? `${idPrefix}-memory-budget-mib`
          : executionLimitsValidation.runTimeoutInvalid
            ? `${idPrefix}-run-timeout-mins`
            : executionLimitsValidation.partitionTimeoutInvalid
              ? `${idPrefix}-partition-timeout-secs`
              : `${idPrefix}-stall-timeout-secs`;
      focusFieldById(targetId);
      throw new Error(executionLimitsValidation.error);
    }
    if (deadLetterValidation.error) {
      const targetId = getFirstDeadLetterErrorFieldId(idPrefix, deadLetterValidation);
      if (targetId) focusFieldById(targetId);
      throw new Error(deadLetterValidation.error);
    }
    if (requiresClearConfirmation && !confirmClearSchedules) {
      throw new Error('Confirm clearing all schedules before saving.');
    }
    if (approvedVersionsQuery.isLoading || approvedVersionsQuery.error) {
      throw new Error('Approved policy versions are not ready yet.');
    }
    if (!isSelectedVersionApproved) {
      throw new Error('Select an approved policy version before saving.');
    }
    if (isBackfillPreviewBlocked) {
      throw new Error(saveDisabledReason ?? 'Backfill preview is not ready yet.');
    }
    setError(null);
    try {
      await update.mutateAsync({
        pipelineId: pipeline.id,
        body: {
          name: name.trim(),
          policy_version: policyVersion,
          drift_policy: driftPolicy,
          pre_run_freshness_check_enabled: preRunFreshnessEnabled,
          pre_run_freshness_limit_secs: preRunFreshnessLimitSecs,
          backfill_new_columns: backfillNewColumns,
          ...(schedulesChanged ? { schedules: currentSerializedSchedules } : {}),
          max_concurrent_partitions: executionLimitsValidation.parsedMaxConcurrent,
          memory_limit_bytes: executionLimitsValidation.parsedMemoryLimitBytes,
          run_timeout_secs: executionLimitsValidation.parsedRunTimeoutSecs,
          partition_timeout_secs: executionLimitsValidation.parsedPartitionTimeoutSecs,
          stall_timeout_secs: executionLimitsValidation.parsedStallTimeoutSecs,
          ...(deadLetterPolicyChanged || deadLetterPolicy.mode === 'quarantine_continue'
            ? {
                dead_letter_policy: serializeDeadLetterPolicy(
                  deadLetterPolicy,
                  deadLetterValidation,
                ),
              }
            : {}),
          destination_namespace_mode: namingDraft.mode ?? undefined,
          destination_namespace_format:
            namingDraft.mode === 'custom' ? namingDraft.format.trim() || null : null,
          destination_table_prefix: namingDraft.tablePrefix.trim() || null,
          include_destination_metadata_columns: includeMetadataColumns,
          post_job_scripts: draftsToPostJobScriptInputs(postJobScripts),
          tag_ids: tagIds,
          worker_zone: workerZoneValidation.value,
        },
      });
      onRegisterDirtyGuard?.(null);
      onDone();
    } catch (err) {
      setError(errorMessage(err));
      throw err;
    }
  }, [
    pipeline.id,
    isScheduleInvalid,
    firstInvalidRow,
    expandedScheduleKey,
    setExpandedScheduleKey,
    name,
    namingValidation,
    postJobScripts,
    executionLimitsValidation,
    deadLetterPolicy,
    deadLetterValidation,
    deadLetterPolicyChanged,
    saveDisabledReason,
    requiresClearConfirmation,
    confirmClearSchedules,
    approvedVersionsQuery.isLoading,
    approvedVersionsQuery.error,
    isSelectedVersionApproved,
    isBackfillPreviewBlocked,
    update,
    policyVersion,
    driftPolicy,
    preRunFreshnessEnabled,
    preRunFreshnessLimitSecs,
    backfillNewColumns,
    schedulesChanged,
    currentSerializedSchedules,
    namingDraft,
    includeMetadataColumns,
    tagIds,
    workerZoneValidation,
    onRegisterDirtyGuard,
    onDone,
  ]);

  const discardChanges = useCallback(() => {
    onRegisterDirtyGuard?.(null);
    onDone();
  }, [onRegisterDirtyGuard, onDone]);

  const saveChangesRef = useRef(persistChanges);
  const discardChangesRef = useRef(discardChanges);
  useEffect(() => {
    saveChangesRef.current = persistChanges;
    discardChangesRef.current = discardChanges;
  }, [persistChanges, discardChanges]);

  useEffect(() => {
    if (!onRegisterDirtyGuard) return;
    if (!isDirty) {
      onRegisterDirtyGuard(null);
      return;
    }
    onRegisterDirtyGuard({
      title: 'Unsaved pipeline changes',
      description: (
        <>
          You have unsaved edits on <strong>{pipeline.name}</strong>. Save them, discard them, or
          stay on this pipeline?
        </>
      ),
      saveLabel: 'Save & continue',
      canSave: canSaveForGuard,
      saveDisabledReason,
      discard: () => discardChangesRef.current(),
      save: () => saveChangesRef.current(),
    });
    return () => onRegisterDirtyGuard(null);
  }, [isDirty, onRegisterDirtyGuard, pipeline.name, canSaveForGuard, saveDisabledReason]);

  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (update.isPending) return;
    void persistChanges().catch(() => {
      // Validation and API errors are surfaced inline via form state.
    });
  };

  return (
    <form
      onSubmit={submit}
      noValidate
      aria-label={`Edit pipeline ${pipeline.name}`}
      className="rounded-xl border border-slate-200 bg-slate-50/90 p-4 space-y-3 text-xs"
    >
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <FormField
          id={`edit-pipeline-name-${pipeline.id}`}
          label="Pipeline name"
          error={nameError}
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
              }}
              className="w-full rounded-md px-2 py-1"
            />
          )}
        </FormField>
        <div>
          <label className="block">
            <span className="font-medium text-slate-700">Policy version (approved)</span>
            <Select
              value={String(policyVersion)}
              disabled={approvedVersionsQuery.isLoading}
              aria-describedby={!isSelectedVersionApproved ? policyVersionWarningId : undefined}
              onChange={(e) => {
                const parsed = Number.parseInt(e.target.value, 10);
                if (Number.isFinite(parsed)) {
                  setPolicyVersion(parsed);
                  setError(null);
                }
              }}
              className="mt-1 w-full rounded-md px-2 py-1"
            >
              {approvedVersionsQuery.isLoading ? (
                <option value={String(pipeline.policy_version)}>Loading approved versions…</option>
              ) : approvedVersionsQuery.error ? (
                <option value={String(pipeline.policy_version)}>v{pipeline.policy_version}</option>
              ) : (
                versionOptions.map((pv) => (
                  <option key={pv.id} value={String(pv.version)}>
                    v{pv.version} ({pv.isApproved ? 'Approved' : 'Retired'})
                  </option>
                ))
              )}
            </Select>
          </label>
          {!isSelectedVersionApproved && (
            <div
              id={policyVersionWarningId}
              role="alert"
              className="mt-1.5 flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-950"
            >
              <TriangleExclamationPoint
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                aria-hidden="true"
              />
              <p>
                {approvedVersions.length > 0
                  ? `Policy version v${policyVersion} is retired and cannot be saved. Select an approved version to save changes.`
                  : `Policy version v${policyVersion} is retired and no approved policy version is available. Approve a policy version before saving changes.`}
              </p>
            </div>
          )}
        </div>
        <ReadOnlyTargetModeField targetMode={pipeline.target_mode} />
        <div>
          <label className="block">
            <span className="font-medium text-slate-700">Schema-drift gate</span>
            <Select
              value={driftPolicy}
              aria-describedby={`edit-pipeline-${pipeline.id}-drift-policy-help`}
              onChange={(e) => setDriftPolicy(e.target.value as DriftPolicy)}
              className="mt-1 w-full rounded-md px-2 py-1"
            >
              {DRIFT_POLICY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </Select>
          </label>
          <p
            id={`edit-pipeline-${pipeline.id}-drift-policy-help`}
            className="mt-1 text-[11px] text-slate-500"
          >
            Applies to future runs.
          </p>
        </div>
        <div className="sm:col-span-2 space-y-2.5">
          <MultiScheduleListEditor
            idPrefix="edit-pipeline-schedule"
            scopeId={pipeline.id}
            rows={scheduleRows}
            rowEvaluations={rowEvaluations}
            expandedKey={expandedScheduleKey}
            onExpandedKeyChange={setExpandedScheduleKey}
            onUpdateRow={handleUpdateScheduleRow}
            onAddRow={handleAddScheduleRow}
            onRemoveRow={handleRemoveScheduleRow}
            disabled={update.isPending}
          />
          {requiresClearConfirmation && (
            <ClearSchedulesConfirmation
              scheduleCount={initialScheduleCount}
              checked={confirmClearSchedules}
              disabled={update.isPending}
              testId="edit-pipeline-clear-schedules-warning"
              onCheckedChange={setConfirmClearSchedules}
            />
          )}
        </div>
        <div className="sm:col-span-2">
          <PreRunFreshnessFields
            idPrefix={`edit-pipeline-${pipeline.id}`}
            isScheduled={hasAnyScheduledRow}
            enabled={preRunFreshnessEnabled}
            limitSecs={preRunFreshnessLimitSecs}
            onEnabledChange={setPreRunFreshnessEnabled}
            onLimitSecsChange={setPreRunFreshnessLimitSecs}
          />
        </div>
        <div className="sm:col-span-2">
          <BackfillNewColumnsField
            idPrefix={`edit-pipeline-${pipeline.id}`}
            enabled={backfillNewColumns}
            disabled={update.isPending}
            onEnabledChange={(next) => {
              setBackfillNewColumns(next);
              setError(null);
            }}
            preview={backfillPreview}
            isPreviewComparisonActive={shouldComparePolicyVersions}
            comparisonVersions={
              shouldComparePolicyVersions
                ? { fromVersion: pipeline.policy_version, toVersion: policyVersion }
                : null
            }
            isPreviewLoading={isBackfillPreviewLoading}
            previewError={backfillPreviewError}
            onRetryPreview={handleRetryBackfillPreview}
            isRetryingPreview={isRetryingBackfillPreview}
          />
        </div>
        <div className="sm:col-span-2">
          <div className="space-y-2 mb-5">
            <WorkerZoneSelector
              id={`edit-pipeline-worker-zone-${pipeline.id}`}
              testIdPrefix={`edit-pipeline-worker-zone-${pipeline.id}`}
              value={workerZone}
              onChange={(nextZone) => {
                setWorkerZone(nextZone);
                setError(null);
              }}
              error={workerZoneError}
              workers={workers}
              workersLoaded={workersQuery.isSuccess}
              knownZones={[selectedConnection?.worker_zone, selectedSink?.worker_zone]}
              disabled={update.isPending}
              hint="Routes pipeline runs and partition work strictly to workers in this zone."
            />
            <PipelineZoneMismatchWarning
              pipelineZone={workerZone}
              sourceConnectionName={selectedConnection?.name}
              sourceConnectionZone={selectedConnection?.worker_zone}
              targetSinkName={selectedSink?.name}
              targetSinkZone={selectedSink?.worker_zone}
              testIdPrefix={`edit-pipeline-worker-zone-${pipeline.id}`}
            />
            {workersQuery.error && (
              <QueryErrorBanner
                error={workersQuery.error}
                title="Unable to load worker availability."
                onRetry={() => void workersQuery.refetch()}
                isRetrying={workersQuery.isFetching}
                tone="warning"
                compact
                testId={`edit-pipeline-workers-error-${pipeline.id}`}
              />
            )}
            {connectionsQuery.error && (
              <QueryErrorBanner
                error={connectionsQuery.error}
                title="Unable to load source connections."
                onRetry={() => void connectionsQuery.refetch()}
                isRetrying={connectionsQuery.isFetching}
                tone="warning"
                compact
                testId={`edit-pipeline-connections-error-${pipeline.id}`}
              />
            )}
            {sinksQuery.error && (
              <QueryErrorBanner
                error={sinksQuery.error}
                title="Unable to load target sinks."
                onRetry={() => void sinksQuery.refetch()}
                isRetrying={sinksQuery.isFetching}
                tone="warning"
                compact
                testId={`edit-pipeline-sinks-error-${pipeline.id}`}
              />
            )}
          </div>
          <PipelineExecutionLimitsSection
            idPrefix={`edit-pipeline-${pipeline.id}`}
            testId={`edit-pipeline-execution-limits-${pipeline.id}`}
            previewTestId={`edit-pipeline-execution-limits-preview-${pipeline.id}`}
            draft={executionLimits}
            validation={executionLimitsValidation}
            workerMemory={workerMemory}
            onRetryWorkerMemory={onRetryWorkerMemory}
            isRetryingWorkerMemory={isRetryingWorkerMemory}
            disabled={update.isPending}
            onChange={(patch) => {
              setExecutionLimits((prev) => ({ ...prev, ...patch }));
              setError(null);
            }}
          />
        </div>
        <div className="sm:col-span-2">
          <PipelineDeadLetterPolicySection
            idPrefix={`edit-pipeline-${pipeline.id}`}
            testId={`edit-pipeline-dead-letter-policy-${pipeline.id}`}
            sectionRef={deadLetterSectionRef}
            draft={deadLetterPolicy}
            validation={deadLetterValidation}
            disabled={update.isPending}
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
            headingLevel="h4"
          >
            <DestinationNamingSection
              idPrefix={`edit-pipeline-${pipeline.id}`}
              sink={selectedSink}
              expectedSinkId={pipeline.sink_id}
              isSinkLoading={sinksQuery.isLoading}
              sinkError={sinksQuery.error}
              tables={policyTables}
              draft={namingDraft}
              onChange={(next) => {
                setNamingDraft(next);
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
              currentPipelineId={pipeline.id}
              isTablesLoading={policyVersionQuery.isLoading}
              tablesError={policyVersionQuery.error}
              isSiblingTablesLoading={siblingPolicyTables.isLoading}
              siblingTablesError={siblingPolicyTables.error}
              onRetry={() => {
                if (sinksQuery.error) void sinksQuery.refetch();
                if (pipelinesQuery.error) void pipelinesQuery.refetch();
                onNamingRetry();
              }}
              isRetrying={sinksQuery.isFetching || pipelinesQuery.isFetching || isNamingRetrying}
              disabled={update.isPending}
            />
          </LazyInlineSection>
        </div>
        <div className="sm:col-span-2">
          <LazyInlineSection
            loader={PostJobScriptsEditor}
            title="Unable to load Post-Job Scripts editor."
            loadingLabel="Loading post-job scripts editor…"
            headingLevel="h4"
          >
            <PostJobScriptsEditor
              idPrefix={`edit-pipeline-${pipeline.id}`}
              headingLevel="h4"
              scripts={postJobScripts}
              onChange={(next) => {
                setPostJobScripts(next);
                setPostJobValidation((prev) => refreshPostJobScriptsValidation(prev, next));
                setError(null);
              }}
              disabled={update.isPending}
              validation={postJobValidation}
              focusRequest={postJobFocusRequest}
              sqlDialect={
                sinkKindFromRecord(selectedSink) === 'clickhouse' ? 'clickhouse' : 'default'
              }
              allowedDatabase={sinkConfiguredClickHouseDatabase(selectedSink)}
            />
          </LazyInlineSection>
        </div>
        <div className="sm:col-span-2">
          <PipelineTagSelector
            idPrefix={`edit-pipeline-${pipeline.id}`}
            tags={workspaceTags}
            selectedTagIds={tagIds}
            onChange={setTagIds}
            onOpenManage={onOpenManageTags}
            disabled={update.isPending}
            removedDeletedTagCount={removedDeletedTagCount}
            onDismissRemovedDeletedTagNotice={dismissRemovedDeletedTagNotice}
          />
        </div>
      </div>

      <p className="text-[11px] text-slate-500">
        Active runs block edits. Historical runs keep their original policy version.
      </p>

      {approvedVersionsQuery.error && (
        <QueryErrorBanner
          error={approvedVersionsQuery.error}
          title="Unable to load approved versions."
          onRetry={() => void approvedVersionsQuery.refetch()}
          isRetrying={approvedVersionsQuery.isFetching}
        />
      )}

      <FormErrorSummary id={editFormErrorSummaryId} error={error ?? scheduleCountError} />

      <div className="flex items-center justify-end gap-2">
        <OutlinedButton disabled={update.isPending} onClick={discardChanges}>
          Cancel
        </OutlinedButton>
        <ActionButton
          type="submit"
          disabled={
            approvedVersionsQuery.isLoading ||
            Boolean(approvedVersionsQuery.error) ||
            !isSelectedVersionApproved ||
            isBackfillPreviewBlocked ||
            !name.trim() ||
            isScheduleInvalid ||
            (requiresClearConfirmation && !confirmClearSchedules) ||
            !workerZoneValidation.ok ||
            Boolean(executionLimitsValidation.error) ||
            Boolean(deadLetterValidation.error) ||
            !namingValidation.isValid
          }
          pending={update.isPending}
          preserveFocusWhenPending
          pendingLabel="Saving…"
        >
          Save Changes
        </ActionButton>
      </div>
    </form>
  );
}
