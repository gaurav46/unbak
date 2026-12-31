import { useMemo, useRef, useState, type SubmitEvent } from 'react';
import { flushSync } from 'react-dom';
import { errorMessage } from '../../api/client';
import {
  PipelineTagSelector,
  useReconciledPipelineTagIds,
} from '../../components/PipelineTagControls';
import type { OnlineWorkerMemorySummary } from '../../lib/workerMemory';
import {
  useConnections,
  useCreatePipeline,
  usePipelines,
  usePolicies,
  usePolicyVersionSummaries,
  useSinks,
  useSystemWorkers,
} from '../../api/hooks';
import type { DriftPolicy, Pipeline } from '../../api/types';
import type { ScreenId } from '../../components/AppShell';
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
import { validateWorkerZone } from '../../lib/workerZone';
import { LiveStatusRegion } from '../../components/LiveStatusRegion';
import {
  draftsToPostJobScriptInputs,
  refreshPostJobScriptsValidation,
  type PostJobScriptDraft,
  type PostJobScriptFocusRequest,
  type PostJobScriptsValidationResult,
} from '../../lib/postJobScriptsForm';
import {
  defaultNamespaceModeForSink,
  sinkKindFromRecord,
  type DestinationNamingDraft,
} from '../../lib/destinationNaming';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { useSession } from '../../context/SessionContext';
import { useSubmissionLock } from '../../lib/useSubmissionLock';
import { formatRbacRequirement } from '../../lib/rbacGuidance';
import type { AppRoute } from '../../lib/router';
import { DEFAULT_PRE_RUN_FRESHNESS_LIMIT_SECS, formatDriftPolicy } from './shared';
import {
  BackfillNewColumnsField,
  createDeadLetterPolicyDraft,
  createExecutionLimitsDraft,
  DestinationNamingSection,
  DRIFT_POLICY_OPTIONS,
  EMPTY_PIPELINES,
  evaluateScheduleRows,
  getFirstDeadLetterErrorFieldId,
  MAX_PIPELINE_SCHEDULES,
  MultiScheduleListEditor,
  pickNextScheduleDefaultCron,
  PipelineDeadLetterPolicySection,
  PipelineExecutionLimitsSection,
  PostJobScriptsEditor,
  PreRunFreshnessFields,
  ReadOnlyTargetModeField,
  serializeDeadLetterPolicy,
  serializeScheduleRows,
  sinkConfiguredClickHouseDatabase,
  usePipelineNamingPolicyTables,
  validateDeadLetterPolicyDraft,
  validateExecutionLimitsDraft,
  validatePipelineFormSubmission,
  type DeadLetterPolicyDraft,
  type ExecutionLimitsDraft,
  type ScheduleRowDraft,
} from './pipelineFormShared';

export function CreatePipelineForm({
  initialPolicyId = null,
  hasApprover,
  workerMemory,
  onRetryWorkerMemory,
  isRetryingWorkerMemory,
  workspaceTags,
  workspaceTagsReady,
  onOpenManageTags,
  onOpenWizard,
  onNavigate,
  onSelectScreen,
  onDone,
}: {
  initialPolicyId?: string | null;
  hasApprover?: boolean;
  workerMemory: OnlineWorkerMemorySummary;
  onRetryWorkerMemory: () => void;
  isRetryingWorkerMemory: boolean;
  workspaceTags: readonly Pipeline['tags'][number][];
  workspaceTagsReady: boolean;
  onOpenManageTags?: (returnFocusTo?: HTMLElement | null) => void;
  onOpenWizard?: () => void;
  onNavigate?: (route: AppRoute) => boolean;
  onSelectScreen?: (screen: ScreenId) => void;
  onDone: () => void;
}) {
  const { hasPermission } = useSession();
  const canAuthorPolicies = hasPermission('policies:author');
  const canManageUsers = hasPermission('users:manage');
  const policiesQuery = usePolicies();
  const policies = policiesQuery.data ?? [];
  const connectionsQuery = useConnections();
  const connections = connectionsQuery.data ?? [];
  const sinksQuery = useSinks();
  const sinks = sinksQuery.data ?? [];
  const workersQuery = useSystemWorkers();
  const workers = workersQuery.data ?? [];
  const pipelinesQuery = usePipelines();
  const allPipelines = pipelinesQuery.data ?? EMPTY_PIPELINES;
  const create = useCreatePipeline();
  const createLock = useSubmissionLock();
  const [name, setName] = useState('');
  const [policyId, setPolicyId] = useState(() => initialPolicyId ?? '');
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  // Adopt a newly handed-off policy in place instead of remounting, so other route changes (such
  // as opening a run, which drops `policyId` from the URL) never wipe a half-filled form.
  const [handedOffPolicyId, setHandedOffPolicyId] = useState(initialPolicyId);
  if (initialPolicyId !== handedOffPolicyId) {
    setHandedOffPolicyId(initialPolicyId);
    if (initialPolicyId && initialPolicyId !== policyId) {
      setPolicyId(initialPolicyId);
      setSelectedVersion(null);
    }
  }
  const nextScheduleRowKeyRef = useRef(1);
  const [scheduleRows, setScheduleRows] = useState<ScheduleRowDraft[]>(() => [
    {
      key: 'schedule-init-0',
      id: null,
      label: '',
      mode: 'manual',
      cron: '',
      timezone: 'UTC',
      enabled: true,
    },
  ]);
  const [expandedScheduleKey, setExpandedScheduleKey] = useState<string | null>('schedule-init-0');
  const [driftPolicy, setDriftPolicy] = useState<DriftPolicy | ''>('');
  const [preRunFreshnessEnabledOverride, setPreRunFreshnessEnabledOverride] = useState<
    boolean | null
  >(null);
  const [preRunFreshnessLimitSecs, setPreRunFreshnessLimitSecs] = useState<number>(
    DEFAULT_PRE_RUN_FRESHNESS_LIMIT_SECS,
  );
  const [backfillNewColumns, setBackfillNewColumns] = useState<boolean>(false);
  const [workerZone, setWorkerZone] = useState<string | null>(null);
  const workerZoneValidation = useMemo(() => validateWorkerZone(workerZone ?? ''), [workerZone]);
  const workerZoneError = workerZoneValidation.ok ? null : workerZoneValidation.error;
  const [executionLimits, setExecutionLimits] = useState<ExecutionLimitsDraft>(() =>
    createExecutionLimitsDraft(null),
  );
  const executionLimitsValidation = useMemo(
    () => validateExecutionLimitsDraft(executionLimits, null),
    [executionLimits],
  );
  const [deadLetterPolicy, setDeadLetterPolicy] = useState<DeadLetterPolicyDraft>(() =>
    createDeadLetterPolicyDraft(null),
  );
  const deadLetterValidation = useMemo(
    () => validateDeadLetterPolicyDraft(deadLetterPolicy),
    [deadLetterPolicy],
  );
  const createFormErrorSummaryId = 'create-pipeline-error-summary';
  const [namingModeOverride, setNamingModeOverride] = useState<
    DestinationNamingDraft['mode'] | null
  >(null);
  const [namingFormat, setNamingFormat] = useState('');
  const [tablePrefix, setTablePrefix] = useState('');
  const [includeMetadataColumns, setIncludeMetadataColumns] = useState(false);
  const [postJobScripts, setPostJobScripts] = useState<PostJobScriptDraft[]>([]);
  const { tagIds, setTagIds, removedDeletedTagCount, dismissRemovedDeletedTagNotice } =
    useReconciledPipelineTagIds({
      initialTagIds: [],
      workspaceTags,
      workspaceTagsReady,
    });
  const [postJobValidation, setPostJobValidation] = useState<PostJobScriptsValidationResult | null>(
    null,
  );
  const [postJobFocusRequest, setPostJobFocusRequest] = useState<PostJobScriptFocusRequest | null>(
    null,
  );
  const [nameError, setNameError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const missingPolicies = !policiesQuery.isLoading && !policiesQuery.error && policies.length === 0;
  const policy = policies.find((p) => p.id === policyId) ?? policies[0];
  const expectedSinkId = policy?.sink_id ?? null;
  const selectedConnection = connections.find((c) => c.id === policy?.connection_id) ?? null;
  const selectedSink = sinks.find((s) => s.id === expectedSinkId) ?? null;
  const defaultDriftPolicy: DriftPolicy =
    policy?.environment === 'lower-env' ? 'block_breaking' : 'warn';
  const effectiveDriftPolicy: DriftPolicy = driftPolicy || defaultDriftPolicy;
  const effectivePreRunFreshnessEnabled =
    preRunFreshnessEnabledOverride ?? effectiveDriftPolicy !== 'warn';
  const approvedVersionsQuery = usePolicyVersionSummaries(policy?.id ?? null, 'approved');
  const approvedVersions = approvedVersionsQuery.data ?? [];
  const effectiveVersion =
    selectedVersion !== null && approvedVersions.some((v) => v.version === selectedVersion)
      ? selectedVersion
      : (approvedVersions[0]?.version ?? null);
  const activePolicyId = policy?.id ?? null;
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
    policyId: activePolicyId,
    policyVersion: effectiveVersion,
    sinkId: expectedSinkId,
    selectedSink,
    allPipelines,
    namingDraft,
  });
  const hasNoApprovedVersions =
    Boolean(policy) &&
    !approvedVersionsQuery.isLoading &&
    !approvedVersionsQuery.error &&
    approvedVersions.length === 0;

  const { rowEvaluations, firstInvalidRow, scheduleCountError, scheduleListError, hasInvalidCron } =
    useMemo(() => evaluateScheduleRows(scheduleRows), [scheduleRows]);
  const currentSerializedSchedules = useMemo(
    () => serializeScheduleRows(rowEvaluations),
    [rowEvaluations],
  );
  const isScheduleInvalid = hasInvalidCron || scheduleListError !== null;
  const hasAnyScheduledRow = scheduleRows.some((row) => row.mode !== 'manual');

  const handleUpdateScheduleRow = (
    key: string,
    updater: (row: ScheduleRowDraft) => ScheduleRowDraft,
  ) => {
    setScheduleRows((prev) => prev.map((row) => (row.key === key ? updater(row) : row)));
    setError(null);
  };

  const handleAddScheduleRow = (): string | null => {
    if (scheduleRows.length >= MAX_PIPELINE_SCHEDULES) return null;
    const newKey = `schedule-new-${nextScheduleRowKeyRef.current++}`;
    const defaultCron = pickNextScheduleDefaultCron(scheduleRows);
    setScheduleRows((prev) => [
      ...prev,
      {
        key: newKey,
        id: null,
        label: '',
        mode: 'scheduled',
        cron: defaultCron,
        timezone: 'UTC',
        enabled: true,
      },
    ]);
    setExpandedScheduleKey(newKey);
    setError(null);
    return newKey;
  };

  const handleRemoveScheduleRow = (key: string) => {
    const next = scheduleRows.filter((row) => row.key !== key);
    setScheduleRows(next);
    if (expandedScheduleKey === key) {
      setExpandedScheduleKey(next.at(-1)?.key ?? null);
    }
    setError(null);
  };

  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (createLock.isLocked() || create.isPending) return;
    if (isScheduleInvalid && firstInvalidRow && expandedScheduleKey !== firstInvalidRow.row.key) {
      flushSync(() => {
        setExpandedScheduleKey(firstInvalidRow.row.key);
      });
    }
    if (
      !validatePipelineFormSubmission({
        name,
        setNameError,
        nameFieldId: 'create-pipeline-name',
        isCronInvalid: isScheduleInvalid,
        cronFieldId: firstInvalidRow
          ? firstInvalidRow.row.mode === 'scheduled'
            ? `create-pipeline-schedule-preset-${firstInvalidRow.row.key}`
            : `create-pipeline-schedule-cron-${firstInvalidRow.row.key}`
          : 'create-pipeline-schedule-cron',
        namingValidation,
        namingFormatFieldId: 'create-pipeline-namespace-format',
        namingPrefixFieldId: 'create-pipeline-table-prefix',
        postJob: {
          scripts: postJobScripts,
          idPrefix: 'create-pipeline',
          setValidation: setPostJobValidation,
          setFocusRequest: setPostJobFocusRequest,
        },
      })
    ) {
      return;
    }
    if (!workerZoneValidation.ok) {
      focusFieldById('create-pipeline-worker-zone-custom');
      return;
    }
    if (executionLimitsValidation.error) {
      const targetId = executionLimitsValidation.maxConcurrentInvalid
        ? 'create-pipeline-max-concurrent'
        : executionLimitsValidation.memoryBudgetInvalid
          ? 'create-pipeline-memory-budget-mib'
          : executionLimitsValidation.runTimeoutInvalid
            ? 'create-pipeline-run-timeout-mins'
            : executionLimitsValidation.partitionTimeoutInvalid
              ? 'create-pipeline-partition-timeout-secs'
              : 'create-pipeline-stall-timeout-secs';
      focusFieldById(targetId);
      return;
    }
    if (deadLetterValidation.error) {
      const targetId = getFirstDeadLetterErrorFieldId('create-pipeline', deadLetterValidation);
      if (targetId) focusFieldById(targetId);
      return;
    }
    if (
      policiesQuery.isLoading ||
      policiesQuery.error ||
      !policy ||
      approvedVersionsQuery.isLoading ||
      approvedVersionsQuery.error ||
      effectiveVersion === null
    ) {
      return;
    }
    const release = createLock.acquire();
    if (!release) return;
    setError(null);
    const primaryProjected =
      currentSerializedSchedules.find((s) => s.enabled) ?? currentSerializedSchedules[0] ?? null;
    try {
      create.mutate(
        {
          name: name.trim(),
          policy_id: policy.id,
          policy_version: effectiveVersion,
          connection_id: policy.connection_id,
          sink_id: policy.sink_id,
          target_mode: policy.target_mode,
          ...(driftPolicy ? { drift_policy: driftPolicy } : {}),
          pre_run_freshness_check_enabled: hasAnyScheduledRow
            ? effectivePreRunFreshnessEnabled
            : false,
          pre_run_freshness_limit_secs: preRunFreshnessLimitSecs,
          backfill_new_columns: backfillNewColumns,
          schedules: currentSerializedSchedules,
          schedule_cron: primaryProjected ? primaryProjected.cron : null,
          schedule_timezone: primaryProjected ? (primaryProjected.timezone ?? null) : null,
          ...(executionLimitsValidation.parsedMaxConcurrent !== null
            ? { max_concurrent_partitions: executionLimitsValidation.parsedMaxConcurrent }
            : {}),
          ...(executionLimitsValidation.parsedMemoryLimitBytes !== null
            ? { memory_limit_bytes: executionLimitsValidation.parsedMemoryLimitBytes }
            : {}),
          ...(executionLimitsValidation.parsedRunTimeoutSecs !== null
            ? { run_timeout_secs: executionLimitsValidation.parsedRunTimeoutSecs }
            : {}),
          ...(executionLimitsValidation.parsedPartitionTimeoutSecs !== null
            ? { partition_timeout_secs: executionLimitsValidation.parsedPartitionTimeoutSecs }
            : {}),
          ...(executionLimitsValidation.parsedStallTimeoutSecs !== null
            ? { stall_timeout_secs: executionLimitsValidation.parsedStallTimeoutSecs }
            : {}),
          ...(deadLetterPolicy.mode === 'quarantine_continue'
            ? {
                dead_letter_policy: serializeDeadLetterPolicy(
                  deadLetterPolicy,
                  deadLetterValidation,
                ),
              }
            : {}),
          ...(effectiveNamingMode ? { destination_namespace_mode: effectiveNamingMode } : {}),
          destination_namespace_format:
            effectiveNamingMode === 'custom' ? namingDraft.format.trim() || null : null,
          destination_table_prefix: namingDraft.tablePrefix.trim() || null,
          include_destination_metadata_columns: includeMetadataColumns,
          post_job_scripts: draftsToPostJobScriptInputs(postJobScripts),
          ...(tagIds.length > 0 ? { tag_ids: tagIds } : {}),
          ...(workerZoneValidation.value ? { worker_zone: workerZoneValidation.value } : {}),
        },
        {
          onSuccess: onDone,
          onError: (err) => setError(errorMessage(err)),
          onSettled: release,
        },
      );
    } catch (err) {
      release();
      throw err;
    }
  };

  return (
    <form
      onSubmit={submit}
      noValidate
      aria-label="Create pipeline"
      className="rounded-xl border border-slate-200 bg-slate-50 p-4 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs"
    >
      {policiesQuery.error && (
        <QueryErrorBanner
          error={policiesQuery.error}
          title="Unable to load policies."
          onRetry={() => void policiesQuery.refetch()}
          isRetrying={policiesQuery.isFetching}
          className="sm:col-span-2"
        />
      )}
      {missingPolicies && (
        <div
          role="note"
          className="sm:col-span-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-600 space-y-1.5"
        >
          <p>An approved de-identification policy is required before creating a pipeline.</p>
          {canAuthorPolicies && onSelectScreen ? (
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => onSelectScreen('policies')}
                className="font-semibold text-indigo-800 underline underline-offset-2 hover:text-indigo-900"
              >
                Open Policy Editor
              </button>
              {onOpenWizard && (
                <button
                  type="button"
                  onClick={onOpenWizard}
                  className="font-semibold text-indigo-800 underline underline-offset-2 hover:text-indigo-900"
                >
                  Launch Guided Setup
                </button>
              )}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <p className="text-[11px] text-slate-500">
                {formatRbacRequirement('policies:author', 'author policies')}
              </p>
              {onOpenWizard && (
                <button
                  type="button"
                  onClick={onOpenWizard}
                  className="font-semibold text-indigo-800 underline underline-offset-2 hover:text-indigo-900"
                >
                  Launch Guided Setup
                </button>
              )}
            </div>
          )}
        </div>
      )}
      <FormField
        id="create-pipeline-name"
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
      <label className="block">
        <span className="font-medium text-slate-700">Policy</span>
        <Select
          value={policiesQuery.error ? '' : (policy?.id ?? '')}
          disabled={
            policiesQuery.isLoading || Boolean(policiesQuery.error) || policies.length === 0
          }
          onChange={(e) => {
            setPolicyId(e.target.value);
            setSelectedVersion(null);
            setError(null);
          }}
          className="mt-1 w-full rounded-md px-2 py-1"
        >
          {policiesQuery.isLoading ? (
            <option value="">Loading policies…</option>
          ) : policiesQuery.error ? (
            <option value="">Unable to load policies</option>
          ) : policies.length === 0 ? (
            <option value="">No policies available</option>
          ) : (
            policies.map((p) => (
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
            approvedVersionsQuery.error
              ? ''
              : effectiveVersion !== null
                ? String(effectiveVersion)
                : ''
          }
          disabled={
            approvedVersionsQuery.isLoading ||
            Boolean(approvedVersionsQuery.error) ||
            approvedVersions.length === 0
          }
          onChange={(e) => {
            const parsed = Number.parseInt(e.target.value, 10);
            setSelectedVersion(Number.isFinite(parsed) ? parsed : null);
          }}
          className="mt-1 w-full rounded-md px-2 py-1"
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
      <ReadOnlyTargetModeField targetMode={policy?.target_mode ?? null} />
      <div>
        <label className="block">
          <span className="font-medium text-slate-700">Schema-drift gate</span>
          <Select
            value={driftPolicy}
            aria-describedby="create-pipeline-drift-policy-help"
            onChange={(e) => setDriftPolicy(e.target.value as DriftPolicy | '')}
            className="mt-1 w-full rounded-md px-2 py-1"
          >
            <option value="">Environment default ({formatDriftPolicy(defaultDriftPolicy)})</option>
            {DRIFT_POLICY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </Select>
        </label>
        <p id="create-pipeline-drift-policy-help" className="mt-1 text-[11px] text-slate-500">
          Controls whether unresolved schema drift warns or blocks future runs.
        </p>
      </div>
      <div className="sm:col-span-2">
        <MultiScheduleListEditor
          idPrefix="create-pipeline-schedule"
          rows={scheduleRows}
          rowEvaluations={rowEvaluations}
          expandedKey={expandedScheduleKey}
          onExpandedKeyChange={setExpandedScheduleKey}
          onUpdateRow={handleUpdateScheduleRow}
          onAddRow={handleAddScheduleRow}
          onRemoveRow={handleRemoveScheduleRow}
          disabled={create.isPending}
        />
      </div>
      <div className="sm:col-span-2">
        <PreRunFreshnessFields
          idPrefix="create-pipeline"
          isScheduled={hasAnyScheduledRow}
          enabled={effectivePreRunFreshnessEnabled}
          limitSecs={preRunFreshnessLimitSecs}
          onEnabledChange={setPreRunFreshnessEnabledOverride}
          onLimitSecsChange={setPreRunFreshnessLimitSecs}
        />
      </div>
      <div className="sm:col-span-2">
        <BackfillNewColumnsField
          idPrefix="create-pipeline"
          enabled={backfillNewColumns}
          disabled={create.isPending}
          onEnabledChange={(next) => {
            setBackfillNewColumns(next);
            setError(null);
          }}
        />
      </div>
      <div className="sm:col-span-2 space-y-2">
        <WorkerZoneSelector
          id="create-pipeline-worker-zone"
          testIdPrefix="create-pipeline-worker-zone"
          value={workerZone}
          onChange={(nextZone) => {
            setWorkerZone(nextZone);
            setError(null);
          }}
          error={workerZoneError}
          workers={workers}
          workersLoaded={workersQuery.isSuccess}
          knownZones={[selectedConnection?.worker_zone, selectedSink?.worker_zone]}
          disabled={create.isPending}
          hint="Routes pipeline runs and partition work strictly to workers in this zone."
        />
        <PipelineZoneMismatchWarning
          pipelineZone={workerZone}
          sourceConnectionName={selectedConnection?.name}
          sourceConnectionZone={selectedConnection?.worker_zone}
          targetSinkName={selectedSink?.name}
          targetSinkZone={selectedSink?.worker_zone}
          testIdPrefix="create-pipeline-worker-zone"
        />
        {workersQuery.error && (
          <QueryErrorBanner
            error={workersQuery.error}
            title="Unable to load worker availability."
            onRetry={() => void workersQuery.refetch()}
            isRetrying={workersQuery.isFetching}
            tone="warning"
            compact
            testId="create-pipeline-workers-error"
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
            testId="create-pipeline-connections-error"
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
            testId="create-pipeline-sinks-error"
          />
        )}
      </div>
      <div className="sm:col-span-2">
        <PipelineExecutionLimitsSection
          idPrefix="create-pipeline"
          testId="create-pipeline-execution-limits"
          previewTestId="create-pipeline-execution-limits-preview"
          draft={executionLimits}
          validation={executionLimitsValidation}
          workerMemory={workerMemory}
          onRetryWorkerMemory={onRetryWorkerMemory}
          isRetryingWorkerMemory={isRetryingWorkerMemory}
          disabled={create.isPending}
          onChange={(patch) => {
            setExecutionLimits((prev) => ({ ...prev, ...patch }));
            setError(null);
          }}
        />
      </div>
      <div className="sm:col-span-2">
        <PipelineDeadLetterPolicySection
          idPrefix="create-pipeline"
          testId="create-pipeline-dead-letter-policy"
          draft={deadLetterPolicy}
          validation={deadLetterValidation}
          disabled={create.isPending}
          onChange={(patch) => {
            setDeadLetterPolicy((prev) => ({ ...prev, ...patch }));
            setError(null);
          }}
        />
      </div>
      <LiveStatusRegion
        tone="warning"
        icon={null}
        message={
          hasNoApprovedVersions && policy
            ? 'An approved policy version is required before creating a pipeline. Submit and approve a version for this policy first.'
            : null
        }
        className="sm:col-span-2 rounded-lg px-3 py-2.5 text-xs font-medium text-amber-900"
      >
        {hasNoApprovedVersions && policy && (
          <div className="space-y-2 pt-1 font-normal">
            {hasApprover === false && (
              <p data-testid="pipeline-no-approver-note" className="text-xs text-amber-900">
                No active Approver account exists in this workspace.{' '}
                {canManageUsers
                  ? 'Create a second user with the delegated Approver role in Users & Access so submitted policy versions can be approved.'
                  : 'Ask an Admin to provision an Approver account in Users & Access before a policy version can be approved.'}
              </p>
            )}
            {(onNavigate || onSelectScreen) && (
              <div className="flex flex-wrap items-center gap-2">
                {onNavigate && (
                  <>
                    <OutlinedButton
                      tone="primary"
                      onClick={() =>
                        onNavigate({ screen: 'policies', params: { policyId: policy.id } })
                      }
                      size="sm"
                    >
                      Open Policy Editor
                    </OutlinedButton>
                    <OutlinedButton
                      tone="neutral"
                      onClick={() =>
                        onNavigate({ screen: 'approvals', params: { policyId: policy.id } })
                      }
                      size="sm"
                    >
                      Open Approvals
                    </OutlinedButton>
                  </>
                )}
                {hasApprover === false && canManageUsers && (
                  <OutlinedButton
                    tone="primary"
                    onClick={() => {
                      if (onNavigate) {
                        onNavigate({ screen: 'users', params: {} });
                      } else {
                        onSelectScreen?.('users');
                      }
                    }}
                    size="sm"
                  >
                    Open Users &amp; Access
                  </OutlinedButton>
                )}
              </div>
            )}
          </div>
        )}
      </LiveStatusRegion>
      {approvedVersionsQuery.error && (
        <QueryErrorBanner
          error={approvedVersionsQuery.error}
          title="Unable to load approved versions."
          onRetry={() => void approvedVersionsQuery.refetch()}
          isRetrying={approvedVersionsQuery.isFetching}
          className="sm:col-span-2"
        />
      )}
      <div className="sm:col-span-2">
        <LazyInlineSection
          loader={DestinationNamingSection}
          title="Unable to load Destination Naming."
          loadingLabel="Loading destination naming options…"
          headingLevel="h3"
        >
          <DestinationNamingSection
            idPrefix="create-pipeline"
            sink={selectedSink}
            expectedSinkId={expectedSinkId}
            isSinkLoading={sinksQuery.isLoading}
            sinkError={sinksQuery.error}
            tables={policyTables}
            draft={namingDraft}
            onChange={(next) => {
              setNamingModeOverride(next.mode);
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
              Boolean(activePolicyId) &&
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
            disabled={create.isPending}
          />
        </LazyInlineSection>
      </div>
      <div className="sm:col-span-2">
        <LazyInlineSection
          loader={PostJobScriptsEditor}
          title="Unable to load Post-Job Scripts editor."
          loadingLabel="Loading post-job scripts editor…"
          headingLevel="h3"
        >
          <PostJobScriptsEditor
            idPrefix="create-pipeline"
            headingLevel="h3"
            scripts={postJobScripts}
            onChange={(next) => {
              setPostJobScripts(next);
              setPostJobValidation((prev) => refreshPostJobScriptsValidation(prev, next));
              setError(null);
            }}
            disabled={create.isPending}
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
          idPrefix="create-pipeline"
          tags={workspaceTags}
          selectedTagIds={tagIds}
          onChange={setTagIds}
          onOpenManage={onOpenManageTags}
          disabled={create.isPending}
          removedDeletedTagCount={removedDeletedTagCount}
          onDismissRemovedDeletedTagNotice={dismissRemovedDeletedTagNotice}
        />
      </div>
      <p className="sm:col-span-2 text-slate-500">
        The source connection, sink, and target mode come from the selected policy.
      </p>
      <FormErrorSummary
        id={createFormErrorSummaryId}
        error={error ?? scheduleCountError}
        className="sm:col-span-2"
      />
      <div className="sm:col-span-2">
        <ActionButton
          type="submit"
          disabled={
            policiesQuery.isLoading ||
            Boolean(policiesQuery.error) ||
            !policy ||
            approvedVersionsQuery.isLoading ||
            Boolean(approvedVersionsQuery.error) ||
            effectiveVersion === null ||
            isScheduleInvalid ||
            !workerZoneValidation.ok ||
            Boolean(executionLimitsValidation.error) ||
            Boolean(deadLetterValidation.error) ||
            !namingValidation.isValid
          }
          pending={createLock.isPending || create.isPending}
          pendingLabel="Creating…"
        >
          Create Pipeline
        </ActionButton>
      </div>
    </form>
  );
}
