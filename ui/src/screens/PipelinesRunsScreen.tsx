import { useState, type FormEvent } from 'react';
import { Activity, FileCheck, KeyRound, Play, Plus, ScanSearch, ShieldCheck } from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  isRunActive,
  useAbortRun,
  useComplianceReport,
  useConnections,
  useCreatePipeline,
  useDryRunPipeline,
  usePipelines,
  usePolicies,
  usePolicyVersions,
  useRun,
  useRunLineage,
  useRuns,
  useSinks,
  useStartRun,
} from '../api/hooks';
import type { DryRunResponse, Pipeline, RunStatus, TargetMode } from '../api/types';
import { OutlinedButton, Select, TextInput } from '../components/FormControls';
import { InlineDisclosure } from '../components/InlineDisclosure';
import { LoadingStatus } from '../components/LiveStatusRegion';
import { ProgressBar } from '../components/ProgressBar';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import { RunStatusBadge } from '../components/StatusBadge';
import { useSession } from '../context/SessionContext';
import { formatBytes, formatNumber, formatShortHash, formatTimestamp } from '../lib/format';

const RUN_STATUS_OPTIONS: readonly { value: RunStatus; label: string }[] = [
  { value: 'planned', label: 'Planned' },
  { value: 'running', label: 'Running' },
  { value: 'committing', label: 'Committing' },
  { value: 'committed', label: 'Committed' },
  { value: 'failed', label: 'Failed' },
  { value: 'aborted', label: 'Aborted' },
];

export interface PipelinesRunsScreenProps {
  selectedRunId?: string | null;
  onSelectRun?: (runId: string | null) => void;
}

export function PipelinesRunsScreen({
  selectedRunId: routeRunId = null,
  onSelectRun,
}: PipelinesRunsScreenProps = {}) {
  const { hasPermission } = useSession();
  // UI hints mirroring the server's granular RBAC.
  const canCreate = hasPermission('pipelines:manage');
  const canDryRun = hasPermission('pipelines:dry_run');
  const canStart = hasPermission('runs:execute');

  const pipelinesQuery = usePipelines();
  const pipelines = pipelinesQuery.data ?? [];
  const policies = usePolicies().data ?? [];
  const sinks = useSinks().data ?? [];
  const connections = useConnections().data ?? [];
  const dryRun = useDryRunPipeline();
  const startRun = useStartRun();

  const [showCreate, setShowCreate] = useState(false);
  const [plan, setPlan] = useState<DryRunResponse | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [localSelectedRunId, setLocalSelectedRunId] = useState<string | null>(null);
  const [lookupId, setLookupId] = useState('');
  const [pipelineFilter, setPipelineFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<RunStatus | ''>('');

  const runsQuery = useRuns({
    pipelineId: pipelineFilter || undefined,
    status: statusFilter || undefined,
  });
  const runs = runsQuery.data ?? [];

  const selectRun = (runId: string | null) => {
    if (onSelectRun) {
      onSelectRun(runId);
    } else {
      setLocalSelectedRunId(runId);
    }
  };

  // Prefer the URL-selected run (when controlled), otherwise explicit local selection, then newest persisted run.
  const activeRunId = (onSelectRun ? routeRunId : localSelectedRunId) ?? runs[0]?.id ?? null;

  const nameOf = (list: { id: string; name: string }[], id: string) =>
    list.find((x) => x.id === id)?.name ?? id.slice(-8);

  const handleDryRun = (pipeline: Pipeline) => {
    setActionError(null);
    dryRun.mutate(pipeline.id, {
      onSuccess: setPlan,
      onError: (err) => setActionError(errorMessage(err)),
    });
  };

  const handleStart = (pipeline: Pipeline) => {
    setActionError(null);
    startRun.mutate(
      { pipelineId: pipeline.id, body: {} },
      {
        onSuccess: (run) => {
          selectRun(run.id);
        },
        onError: (err) => setActionError(errorMessage(err)),
      },
    );
  };

  return (
    <div className="space-y-6">
      <section aria-labelledby="pipelines-heading" className="space-y-3">
        <InlineDisclosure open={showCreate} onOpenChange={setShowCreate}>
          {({ open, triggerProps, panelProps, toggle }) => (
            <>
              <div className="flex items-center justify-between">
                <h2 id="pipelines-heading" className="text-base font-semibold text-slate-900">
                  Pipelines
                </h2>
                <button
                  {...triggerProps}
                  type="button"
                  disabled={!canCreate}
                  onClick={toggle}
                  className="inline-flex items-center gap-1.5 rounded-full bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  New Pipeline
                </button>
              </div>

              {open && (
                <div {...panelProps}>
                  <CreatePipelineForm onDone={() => setShowCreate(false)} />
                </div>
              )}
            </>
          )}
        </InlineDisclosure>

        {actionError && (
          <div
            role="alert"
            className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
          >
            {actionError}
          </div>
        )}
        {pipelinesQuery.error && (
          <QueryErrorBanner
            error={pipelinesQuery.error}
            title="Unable to load pipelines."
            onRetry={() => void pipelinesQuery.refetch()}
            isRetrying={pipelinesQuery.isFetching}
          />
        )}

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {pipelines.map((pipe) => (
            <div
              key={pipe.id}
              className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs space-y-3"
            >
              <div>
                <h3 className="font-mono text-sm font-bold text-slate-900 break-all sm:break-normal">
                  {pipe.name}
                </h3>
                <p className="text-xs text-slate-600 mt-0.5">
                  {nameOf(connections, pipe.connection_id)} → policy{' '}
                  <strong>
                    {nameOf(policies, pipe.policy_id)} v{pipe.policy_version}
                  </strong>{' '}
                  → {nameOf(sinks, pipe.sink_id)} ({pipe.target_mode})
                </p>
                {pipe.schedule_cron && (
                  <p className="text-xs text-slate-500 font-mono">schedule {pipe.schedule_cron}</p>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                <OutlinedButton
                  disabled={!canDryRun || dryRun.isPending}
                  onClick={() => handleDryRun(pipe)}
                  aria-label={`Dry run (plan) ${pipe.name}`}
                  className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold"
                >
                  <ScanSearch className="h-3.5 w-3.5" aria-hidden="true" />
                  Dry Run (Plan)
                </OutlinedButton>
                <button
                  type="button"
                  disabled={!canStart || startRun.isPending}
                  onClick={() => handleStart(pipe)}
                  aria-label={`Start run ${pipe.name}`}
                  className="inline-flex items-center gap-1.5 rounded-full bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  Start Run
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      {plan && (
        <section
          aria-label="Dry-run execution plan"
          className="rounded-xl border border-indigo-200 bg-indigo-50/50 p-4 sm:p-5 space-y-2"
        >
          <h3 className="text-sm font-semibold text-indigo-950">
            Dry-run plan · {nameOf(pipelines, plan.pipeline_id)}
          </h3>
          <div className="text-xs text-slate-700 flex flex-wrap gap-x-5 gap-y-1">
            <span>
              Read mode: <strong>{plan.read_mode}</strong>
            </span>
            <span>
              Partitions: <strong>{plan.partition_count}</strong>
            </span>
            <span>
              Estimated rows: <strong>{formatNumber(plan.estimated_rows)}</strong>
            </span>
            <span>
              Estimated bytes: <strong>{formatBytes(plan.estimated_bytes)}</strong>
            </span>
          </div>
          <div className="text-[11px] font-mono text-slate-600 break-all sm:break-normal">
            {plan.partition_ids.join(' · ')}
          </div>
          {plan.warnings.map((w) => (
            <div key={w} className="text-xs text-amber-900">
              ⚠ {w}
            </div>
          ))}
        </section>
      )}

      <section aria-labelledby="runs-heading" className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 id="runs-heading" className="text-base font-semibold text-slate-900 mr-1">
              Runs
            </h2>
            <Select
              aria-label="Filter by pipeline"
              value={pipelineFilter}
              onChange={(e) => setPipelineFilter(e.target.value)}
              className="rounded-full py-1 pl-3 pr-7 text-xs font-medium"
            >
              <option value="">All pipelines</option>
              {pipelines.map((pipe) => (
                <option key={pipe.id} value={pipe.id}>
                  {pipe.name}
                </option>
              ))}
            </Select>
            <Select
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as RunStatus | '')}
              className="rounded-full py-1 pl-3 pr-7 text-xs font-medium"
            >
              <option value="">All statuses</option>
              {RUN_STATUS_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </Select>
          </div>
          <form
            className="flex flex-wrap items-center gap-2 w-full sm:w-auto"
            onSubmit={(e: FormEvent<HTMLFormElement>) => {
              e.preventDefault();
              if (lookupId.trim()) selectRun(lookupId.trim());
            }}
          >
            <label htmlFor="run-lookup" className="text-xs text-slate-700 whitespace-nowrap">
              Open run by ID
            </label>
            <TextInput
              id="run-lookup"
              value={lookupId}
              onChange={(e) => setLookupId(e.target.value)}
              className="min-w-0 flex-1 sm:w-56 sm:flex-none rounded-full px-3 py-1.5 sm:py-1 font-mono text-xs"
            />
            <OutlinedButton
              type="submit"
              className="rounded-full px-3.5 py-1.5 sm:py-1 text-xs font-semibold shrink-0"
            >
              Open
            </OutlinedButton>
          </form>
        </div>

        {runsQuery.error && (
          <QueryErrorBanner
            error={runsQuery.error}
            title="Unable to load recent runs."
            onRetry={() => void runsQuery.refetch()}
            isRetrying={runsQuery.isFetching}
          />
        )}

        <div className="rounded-xl border border-slate-200 bg-white shadow-xs overflow-hidden">
          <div className="px-4 sm:px-5 py-3 border-b border-slate-100">
            <h3 className="text-sm font-semibold text-slate-900">Recent Runs</h3>
          </div>
          {runsQuery.isLoading ? (
            <div className="px-4 sm:px-5 py-4">
              <LoadingStatus as="p" className="text-xs text-slate-500">
                Loading recent runs…
              </LoadingStatus>
            </div>
          ) : runs.length === 0 ? (
            <p className="px-4 sm:px-5 py-4 text-xs text-slate-500">
              {pipelineFilter || statusFilter
                ? 'No runs match the selected filters.'
                : 'Start a run, or open one by ID, to see its progress and compliance report.'}
            </p>
          ) : (
            <div className="overflow-x-auto" role="region" aria-label="Recent runs">
              <table className="min-w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-100 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    <th scope="col" className="py-2.5 px-4 sm:px-5">
                      Pipeline
                    </th>
                    <th scope="col" className="py-2.5 px-4">
                      Status
                    </th>
                    <th scope="col" className="py-2.5 px-4">
                      Started
                    </th>
                    <th scope="col" className="py-2.5 px-4">
                      Partitions
                    </th>
                    <th scope="col" className="py-2.5 px-4">
                      Rows out
                    </th>
                    <th scope="col" className="py-2.5 px-4 sm:px-5">
                      Run ID
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs tabular-nums">
                  {runs.map((run) => {
                    const isSelected = activeRunId === run.id;
                    const done = run.partitions.filter((p) => p.status === 'completed').length;
                    const total = run.partitions.length;
                    const pipelineName = nameOf(pipelines, run.pipeline_id);
                    const shortId = `run-${run.id.slice(-8)}`;
                    return (
                      <tr
                        key={run.id}
                        className={isSelected ? 'bg-indigo-50' : 'hover:bg-slate-50'}
                      >
                        <td className="py-3 px-4 sm:px-5">
                          <button
                            type="button"
                            aria-pressed={isSelected}
                            onClick={() => selectRun(run.id)}
                            className="text-left font-medium text-slate-900 hover:text-indigo-700 hover:underline"
                          >
                            {pipelineName}
                          </button>
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap">
                          <RunStatusBadge status={run.status} />
                        </td>
                        <td className="py-3 px-4 text-slate-600 whitespace-nowrap">
                          {formatTimestamp(run.started_at)}
                        </td>
                        <td className="py-3 px-4 text-slate-700 whitespace-nowrap">
                          {done} / {total}
                        </td>
                        <td className="py-3 px-4 text-slate-700 whitespace-nowrap">
                          {formatNumber(run.rows_out)}
                        </td>
                        <td className="py-3 px-4 sm:px-5 font-mono text-slate-700 whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => selectRun(run.id)}
                            aria-label={`Select run ${shortId}`}
                            className="font-mono text-slate-700 hover:text-indigo-700 hover:underline"
                          >
                            {shortId}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {activeRunId ? (
          <RunDetail runId={activeRunId} pipelines={pipelines} />
        ) : (
          <p className="text-sm text-slate-500">
            Start a run, or open one by ID, to see its progress and compliance report.
          </p>
        )}
      </section>
    </div>
  );
}

function CreatePipelineForm({ onDone }: { onDone: () => void }) {
  const policies = usePolicies().data ?? [];
  const create = useCreatePipeline();
  const [name, setName] = useState('');
  const [policyId, setPolicyId] = useState('');
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [cron, setCron] = useState('');
  const [targetMode, setTargetMode] = useState<TargetMode | ''>('');
  const [error, setError] = useState<string | null>(null);

  const policy = policies.find((p) => p.id === policyId) ?? policies[0];
  const approvedVersionsQuery = usePolicyVersions(policy?.id ?? null, 'approved');
  const approvedVersions = approvedVersionsQuery.data ?? [];
  const effectiveVersion =
    selectedVersion !== null && approvedVersions.some((v) => v.version === selectedVersion)
      ? selectedVersion
      : (approvedVersions[0]?.version ?? null);
  const hasNoApprovedVersions =
    Boolean(policy) &&
    !approvedVersionsQuery.isLoading &&
    !approvedVersionsQuery.error &&
    approvedVersions.length === 0;

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!policy || effectiveVersion === null) return;
    setError(null);
    create.mutate(
      {
        name: name.trim(),
        policy_id: policy.id,
        policy_version: effectiveVersion,
        connection_id: policy.connection_id,
        sink_id: policy.sink_id,
        target_mode: targetMode || policy.target_mode,
        schedule_cron: cron.trim() || null,
      },
      { onSuccess: onDone, onError: (err) => setError(errorMessage(err)) },
    );
  };

  return (
    <form
      onSubmit={submit}
      aria-label="Create pipeline"
      className="rounded-xl border border-slate-200 bg-slate-50 p-4 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs"
    >
      <label className="block">
        <span className="font-medium text-slate-700">Pipeline name</span>
        <TextInput
          required
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="mt-1 w-full rounded-md px-2 py-1"
        />
      </label>
      <label className="block">
        <span className="font-medium text-slate-700">Policy</span>
        <Select
          value={policy?.id ?? ''}
          onChange={(e) => {
            setPolicyId(e.target.value);
            setSelectedVersion(null);
            setError(null);
          }}
          className="mt-1 w-full rounded-md px-2 py-1"
        >
          {policies.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
      </label>
      <label className="block">
        <span className="font-medium text-slate-700">Policy version (approved)</span>
        <Select
          value={effectiveVersion !== null ? String(effectiveVersion) : ''}
          disabled={approvedVersionsQuery.isLoading || approvedVersions.length === 0}
          onChange={(e) => {
            const parsed = Number.parseInt(e.target.value, 10);
            setSelectedVersion(Number.isFinite(parsed) ? parsed : null);
          }}
          className="mt-1 w-full rounded-md px-2 py-1"
        >
          {approvedVersionsQuery.isLoading ? (
            <option value="">Loading approved versions…</option>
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
      <label className="block">
        <span className="font-medium text-slate-700">Target mode</span>
        <Select
          value={targetMode}
          onChange={(e) => setTargetMode(e.target.value as TargetMode | '')}
          className="mt-1 w-full rounded-md px-2 py-1"
        >
          <option value="">policy default ({policy?.target_mode ?? '—'})</option>
          <option value="raw">raw</option>
          <option value="lake">lake</option>
        </Select>
      </label>
      <label className="block sm:col-span-2">
        <span className="font-medium text-slate-700">Schedule (cron, optional)</span>
        <TextInput
          value={cron}
          onChange={(e) => setCron(e.target.value)}
          placeholder="0 2 * * *"
          className="mt-1 w-full rounded-md px-2 py-1 font-mono"
        />
      </label>
      {hasNoApprovedVersions && (
        <p role="status" className="sm:col-span-2 text-amber-900 font-medium">
          An approved policy version is required before creating a pipeline. Submit and approve a
          version for this policy first.
        </p>
      )}
      {approvedVersionsQuery.error && (
        <div role="alert" className="sm:col-span-2 text-rose-700">
          Unable to load approved versions: {errorMessage(approvedVersionsQuery.error)}
        </div>
      )}
      <p className="sm:col-span-2 text-slate-500">
        The source connection and sink come from the selected policy.
      </p>
      {error && (
        <div role="alert" className="sm:col-span-2 text-rose-700">
          {error}
        </div>
      )}
      <div className="sm:col-span-2">
        <button
          type="submit"
          disabled={
            create.isPending ||
            !policy ||
            approvedVersionsQuery.isLoading ||
            effectiveVersion === null
          }
          className="rounded-full bg-indigo-600 px-3 py-1.5 font-semibold text-white disabled:opacity-50"
        >
          Create Pipeline
        </button>
      </div>
    </form>
  );
}

function RunDetail({ runId, pipelines }: { runId: string; pipelines: readonly Pipeline[] }) {
  const { hasPermission } = useSession();
  const canAbort = hasPermission('runs:execute');
  const runQuery = useRun(runId);
  const run = runQuery.data;
  const committed = run?.status === 'committed';
  const reportQuery = useComplianceReport(runId, committed);
  const lineageQuery = useRunLineage(runId, committed);
  const abort = useAbortRun();
  const [abortReason, setAbortReason] = useState('');
  const [abortError, setAbortError] = useState<string | null>(null);

  if (runQuery.isLoading) {
    return (
      <LoadingStatus as="p" className="text-sm text-slate-500">
        Loading run…
      </LoadingStatus>
    );
  }
  if (runQuery.error || !run) {
    return (
      <QueryErrorBanner
        error={runQuery.error}
        title="Unable to load run details."
        fallback="Run not found."
        onRetry={() => void runQuery.refetch()}
        isRetrying={runQuery.isFetching}
      />
    );
  }

  const done = run.partitions.filter((p) => p.status === 'completed').length;
  const total = run.partitions.length;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const report = reportQuery.data;
  const pipelineName =
    pipelines.find((p) => p.id === run.pipeline_id)?.name ?? run.pipeline_id.slice(-8);

  return (
    <div className="space-y-4">
      <article
        aria-label={`Run ${run.id}`}
        className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <Activity className="h-4 w-4 text-indigo-600 shrink-0" aria-hidden="true" />
            <h3 className="text-sm font-bold text-slate-900">
              {pipelineName} ·{' '}
              <span className="font-mono font-semibold break-all sm:break-normal">{run.id}</span>
            </h3>
            <RunStatusBadge status={run.status} />
          </div>
          <span className="text-xs text-slate-600">
            Read mode <strong>{run.read_mode}</strong>
            {run.commit_id && (
              <>
                {' '}
                · commit <span className="font-mono">{run.commit_id}</span>
              </>
            )}
          </span>
        </div>

        <div>
          <div className="flex flex-wrap justify-between gap-2 text-xs text-slate-600 mb-1">
            <span>
              Partitions {done} / {total}
            </span>
            <span>
              {formatNumber(run.rows_in)} rows in · {formatNumber(run.rows_out)} rows out ·{' '}
              {formatBytes(run.bytes_written)}
            </span>
          </div>
          <ProgressBar value={pct} ariaLabel="Partitions completed" tone="primary" />
        </div>

        <div className="overflow-x-auto rounded-lg border border-slate-200">
          <table className="min-w-full text-left text-xs">
            <thead className="bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
              <tr>
                <th scope="col" className="px-3 py-2">
                  Partition
                </th>
                <th scope="col" className="px-3 py-2">
                  Status
                </th>
                <th scope="col" className="px-3 py-2">
                  Attempts
                </th>
                <th scope="col" className="px-3 py-2">
                  Lease owner
                </th>
                <th scope="col" className="px-3 py-2">
                  Rows out
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {run.partitions.map((p) => (
                <tr key={p.id}>
                  <td className="px-3 py-1.5 font-mono">{p.partition_id}</td>
                  <td className="px-3 py-1.5">
                    {p.status}
                    {p.error_kind ? ` (${p.error_kind})` : ''}
                  </td>
                  <td className="px-3 py-1.5">
                    {p.attempts}/{p.max_attempts}
                  </td>
                  <td className="px-3 py-1.5 font-mono">{p.lease_owner ?? '—'}</td>
                  <td className="px-3 py-1.5">
                    {p.write_manifest ? formatNumber(p.write_manifest.rows_out) : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {canAbort && isRunActive(run) && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <label htmlFor="abort-reason">Abort reason</label>
            <TextInput
              id="abort-reason"
              value={abortReason}
              onChange={(e) => setAbortReason(e.target.value)}
              className="min-w-0 flex-1 w-full sm:w-auto sm:min-w-[200px] rounded-md px-2 py-1"
            />
            <button
              type="button"
              disabled={!abortReason.trim() || abort.isPending}
              onClick={() =>
                abort.mutate(
                  { runId: run.id, body: { reason: abortReason.trim() } },
                  { onError: (err) => setAbortError(errorMessage(err)) },
                )
              }
              className="rounded-full bg-rose-600 px-2.5 py-1 font-semibold text-white disabled:opacity-50"
            >
              Abort Run
            </button>
            {abortError && (
              <span role="alert" className="text-rose-700">
                {abortError}
              </span>
            )}
          </div>
        )}
      </article>

      {committed && report && (
        <section
          aria-labelledby="compliance-heading"
          className="rounded-xl border border-emerald-200 bg-white p-4 sm:p-5 shadow-xs space-y-3"
        >
          <h3
            id="compliance-heading"
            className="flex items-center gap-2 text-sm font-semibold text-slate-900"
          >
            <FileCheck className="h-4 w-4 text-emerald-600" aria-hidden="true" />
            Compliance report
          </h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-slate-700">
            <div className="flex items-center gap-1.5">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
              Canary leak scan: <strong>{report.leak_scan_passed ? 'passed' : 'FAILED'}</strong>
            </div>
            <div>
              Fuzzy pages measured: <strong>{report.fuzzy_pages_measured}</strong>
            </div>
            <div>
              Rows: <strong>{formatNumber(report.rows_in)}</strong> in →{' '}
              <strong>{formatNumber(report.rows_out)}</strong> out
            </div>
            <div className="font-mono">Report hash {formatShortHash(report.report_hash)}</div>
            <div className="sm:col-span-2 flex flex-wrap items-center gap-2">
              <KeyRound className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
              Key versions:{' '}
              {Object.entries(report.key_versions).map(([k, v]) => (
                <span key={k} className="rounded bg-slate-100 px-1.5 py-0.5 font-mono">
                  {k} v{v}
                </span>
              ))}
              {Object.keys(report.key_versions).length === 0 && '—'}
            </div>
            {Object.keys(report.row_rule_hits).length > 0 && (
              <div className="sm:col-span-2">
                Row-rule hits:{' '}
                {Object.entries(report.row_rule_hits)
                  .map(([rule, hits]) => `${rule}: ${formatNumber(hits)}`)
                  .join(' · ')}
              </div>
            )}
          </div>
          <div className="overflow-x-auto rounded-lg border border-slate-200">
            <table className="min-w-full text-left text-xs">
              <thead className="bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                <tr>
                  <th scope="col" className="px-3 py-1.5">
                    Table
                  </th>
                  <th scope="col" className="px-3 py-1.5">
                    Column
                  </th>
                  <th scope="col" className="px-3 py-1.5">
                    Classification
                  </th>
                  <th scope="col" className="px-3 py-1.5">
                    Rule
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {report.column_summary.map((c) => (
                  <tr key={`${c.table}.${c.column}`}>
                    <td className="px-3 py-1 font-mono">{c.table}</td>
                    <td className="px-3 py-1 font-mono">{c.column}</td>
                    <td className="px-3 py-1">{c.classification}</td>
                    <td className="px-3 py-1 font-mono">{c.rule}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {committed && (lineageQuery.data?.length ?? 0) > 0 && (
        <section
          aria-labelledby="lineage-heading"
          className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs"
        >
          <h3 id="lineage-heading" className="text-sm font-semibold text-slate-900 mb-2">
            Column lineage
          </h3>
          <ul className="space-y-1 text-xs font-mono text-slate-700">
            {lineageQuery.data?.map((e) => (
              <li key={e.id} className="break-all sm:break-normal">
                {e.source_table}.{e.source_column} → {e.dest_table}.{e.dest_column} ({e.rule})
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
