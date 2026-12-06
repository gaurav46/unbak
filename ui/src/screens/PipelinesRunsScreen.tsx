import { useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  FileCheck,
  KeyRound,
  Play,
  ScanSearch,
  ShieldCheck,
} from 'lucide-react';
import {
  useComplianceReport,
  useDryRunPipeline,
  usePipelines,
  useRuns,
  useTriggerPipelineRun,
} from '../api/hooks';
import { ClassificationBadge, RunStatusBadge } from '../components/StatusBadge';
import { useSession } from '../context/SessionContext';
import { formatBytes, formatDuration, formatNumber, formatShortHash } from '../lib/format';

export function PipelinesRunsScreen() {
  const { user } = useSession();
  const canOperate =
    user.role === 'Operator' || user.role === 'Admin' || user.role === 'DataSteward';

  const pipelinesQuery = usePipelines();
  const runsQuery = useRuns();
  const dryRunMutation = useDryRunPipeline();
  const triggerRunMutation = useTriggerPipelineRun();

  const [selectedReportRunId, setSelectedReportRunId] = useState<string | null>('run-20261205-001');

  const reportQuery = useComplianceReport(selectedReportRunId);

  const activeRun = (runsQuery.data ?? []).find((r) => r.status === 'running');
  const activeRunByteBudgetPct =
    activeRun && activeRun.progress.byte_budget_limit_bytes > 0
      ? Math.min(
          100,
          Math.round(
            (activeRun.progress.byte_budget_used_bytes /
              activeRun.progress.byte_budget_limit_bytes) *
              100,
          ),
        )
      : 0;

  return (
    <div className="space-y-6">
      {/* Pipelines & Dry Run / Trigger */}
      <section aria-labelledby="pipelines-heading" className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 id="pipelines-heading" className="text-base font-semibold text-slate-900">
            Configured Pipelines
          </h2>
          <span className="text-xs text-slate-500">
            Partition-aware execution · Projection pushdown enforced
          </span>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {(pipelinesQuery.data ?? []).map((pipe) => (
            <div
              key={pipe.id}
              className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs space-y-3"
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 className="font-mono text-sm font-bold text-slate-900">{pipe.name}</h3>
                  <p className="text-xs text-slate-600 mt-0.5">
                    Policy: <strong>{pipe.policy_version_label}</strong> → Sink:{' '}
                    <span className="font-mono">{pipe.sink_name}</span> ({pipe.target_mode})
                  </p>
                </div>
                <span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-xs font-medium text-slate-700">
                  {pipe.environment_tag}
                </span>
              </div>

              <div className="text-xs text-slate-500 flex flex-wrap gap-x-4 gap-y-1">
                <span>
                  Snapshot: <code className="font-mono text-slate-700">{pipe.snapshot_id}</code>
                </span>
                <span>
                  Schedule: <code className="font-mono text-slate-700">{pipe.schedule}</code>
                </span>
              </div>

              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  disabled={dryRunMutation.isPending}
                  onClick={() => dryRunMutation.mutate(pipe.id)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50"
                >
                  <ScanSearch className="h-3.5 w-3.5" aria-hidden="true" />
                  Dry Run (Plan)
                </button>
                <button
                  type="button"
                  disabled={!canOperate || triggerRunMutation.isPending}
                  onClick={() =>
                    triggerRunMutation.mutate(pipe.id, {
                      onSuccess: (createdRun) => {
                        if (createdRun.compliance_report_id) {
                          setSelectedReportRunId(createdRun.id);
                        }
                      },
                    })
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  Start Run
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Dry-Run Plan Card */}
      {dryRunMutation.data && (
        <section
          aria-labelledby="dry-run-heading"
          className="rounded-xl border border-indigo-200 bg-white p-5 shadow-xs space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <ScanSearch className="h-5 w-5 text-indigo-600" aria-hidden="true" />
              <h2 id="dry-run-heading" className="text-base font-semibold text-slate-900">
                Dry-Run Execution Plan
              </h2>
            </div>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-indigo-200 bg-indigo-50 px-3 py-1 text-xs font-bold text-indigo-900">
              Read Mode: {dryRunMutation.data.read_mode}
            </span>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <div className="text-[11px] font-medium text-slate-500">Estimated Bytes to Read</div>
              <div className="mt-1 text-base font-bold text-slate-900">
                {formatBytes(dryRunMutation.data.estimated_bytes_to_read)}
              </div>
              <div className="text-[11px] text-slate-500">
                of {formatBytes(dryRunMutation.data.total_backup_bytes)} total
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <div className="text-[11px] font-medium text-slate-500">Partition Count</div>
              <div className="mt-1 text-base font-bold text-slate-900">
                {formatNumber(dryRunMutation.data.partition_count)}
              </div>
              <div className="text-[11px] text-slate-500">SKIP LOCKED lease queue</div>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <div className="text-[11px] font-medium text-slate-500">Projected Schema</div>
              <div className="mt-1 text-base font-bold text-slate-900">
                {dryRunMutation.data.tables_planned} tables ·{' '}
                {dryRunMutation.data.columns_projected} cols
              </div>
              <div className="text-[11px] text-slate-500">Minimal allow-list projection</div>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <div className="text-[11px] font-medium text-slate-500">Estimated Duration</div>
              <div className="mt-1 text-base font-bold text-slate-900">
                {formatDuration(dryRunMutation.data.estimated_duration_secs)}
              </div>
              <div className="text-[11px] text-slate-500">Deterministic partition plan</div>
            </div>
          </div>

          {dryRunMutation.data.warnings.length > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 space-y-1">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-900">
                <AlertTriangle className="h-4 w-4" aria-hidden="true" />
                Planner Warnings
              </div>
              <ul className="list-disc pl-5 text-xs text-amber-900 space-y-0.5">
                {dryRunMutation.data.warnings.map((w, idx) => (
                  <li key={`plan-warn-${idx}`}>{w}</li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      {/* Live Run Progress Panel */}
      {activeRun && (
        <section
          aria-labelledby="live-run-heading"
          className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Activity className="h-5 w-5 text-indigo-600" aria-hidden="true" />
              <div>
                <h2 id="live-run-heading" className="text-base font-semibold text-slate-900">
                  Live Run Progress · <span className="font-mono">{activeRun.id}</span>
                </h2>
                <p className="text-xs text-slate-500">
                  {activeRun.pipeline_name} · Read Mode: {activeRun.read_mode}
                </p>
              </div>
            </div>
            <RunStatusBadge status={activeRun.status} />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-slate-600">Worker Byte Budget</span>
                <span className="font-mono font-semibold text-slate-900">
                  {activeRunByteBudgetPct}%
                </span>
              </div>
              <div
                role="progressbar"
                aria-label="Worker byte budget usage"
                aria-valuenow={activeRunByteBudgetPct}
                aria-valuemin={0}
                aria-valuemax={100}
                className="h-2 rounded-full bg-slate-200 overflow-hidden"
              >
                <div
                  className="h-full bg-indigo-600 rounded-full"
                  style={{ width: `${activeRunByteBudgetPct}%` }}
                />
              </div>
              <div className="text-[11px] font-mono text-slate-500">
                {formatBytes(activeRun.progress.byte_budget_used_bytes)} /{' '}
                {formatBytes(activeRun.progress.byte_budget_limit_bytes)}
              </div>
            </div>

            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5">
              <div className="text-xs font-medium text-slate-600">Leased Partitions</div>
              <div className="mt-1 text-lg font-bold text-slate-900">
                {activeRun.progress.leased_partitions} active
              </div>
              <div className="text-[11px] text-slate-500">
                {activeRun.progress.completed_partitions} / {activeRun.progress.total_partitions}{' '}
                completed ({activeRun.progress.active_workers} workers)
              </div>
            </div>

            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5">
              <div className="text-xs font-medium text-slate-600">Throughput</div>
              <div className="mt-1 text-lg font-bold text-slate-900">
                {formatNumber(activeRun.progress.rows_per_sec)} rows/s
              </div>
              <div className="text-[11px] text-slate-500">Arrow RecordBatch pipeline</div>
            </div>

            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5">
              <div className="text-xs font-medium text-slate-600">Rows Read / Emitted</div>
              <div className="mt-1 text-sm font-bold text-slate-900 font-mono">
                {formatNumber(activeRun.progress.rows_read)}
              </div>
              <div className="text-[11px] font-mono text-emerald-700">
                Emitted: {formatNumber(activeRun.progress.rows_emitted)}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Run History */}
      <section
        aria-labelledby="run-history-heading"
        className="rounded-xl border border-slate-200 bg-white shadow-xs overflow-hidden"
      >
        <div className="border-b border-slate-200 px-5 py-3.5 flex items-center gap-2">
          <Cpu className="h-4 w-4 text-indigo-600" aria-hidden="true" />
          <h2 id="run-history-heading" className="text-sm font-semibold text-slate-900">
            Run History
          </h2>
        </div>

        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
            <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              <tr>
                <th scope="col" className="px-4 py-2.5">
                  Run ID
                </th>
                <th scope="col" className="px-4 py-2.5">
                  Pipeline
                </th>
                <th scope="col" className="px-4 py-2.5">
                  Status
                </th>
                <th scope="col" className="px-4 py-2.5">
                  Read Mode
                </th>
                <th scope="col" className="px-4 py-2.5">
                  Partitions
                </th>
                <th scope="col" className="px-4 py-2.5">
                  Rows Out
                </th>
                <th scope="col" className="px-4 py-2.5">
                  Compliance Report
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {(runsQuery.data ?? []).map((run) => (
                <tr key={run.id} className="hover:bg-slate-50">
                  <td className="px-4 py-3 font-mono font-semibold text-slate-900">{run.id}</td>
                  <td className="px-4 py-3">
                    <div className="font-medium text-slate-900">{run.pipeline_name}</div>
                    <div className="text-[11px] text-slate-500">{run.policy_version_label}</div>
                  </td>
                  <td className="px-4 py-3">
                    <RunStatusBadge status={run.status} />
                  </td>
                  <td className="px-4 py-3 font-mono text-slate-700">{run.read_mode}</td>
                  <td className="px-4 py-3 font-mono text-slate-700">
                    {run.progress.completed_partitions}/{run.progress.total_partitions}
                  </td>
                  <td className="px-4 py-3 font-mono text-slate-700">
                    {formatNumber(run.progress.rows_emitted)}
                  </td>
                  <td className="px-4 py-3">
                    {run.compliance_report_id ? (
                      <button
                        type="button"
                        onClick={() => setSelectedReportRunId(run.id)}
                        className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-semibold ${
                          selectedReportRunId === run.id
                            ? 'bg-indigo-600 text-white'
                            : 'border border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        <FileCheck className="h-3.5 w-3.5" aria-hidden="true" />
                        View Report
                      </button>
                    ) : (
                      <span className="text-slate-400">Pending commit</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Immutable Compliance Report Viewer */}
      {reportQuery.data && (
        <section
          aria-labelledby="compliance-report-heading"
          className="rounded-xl border border-emerald-200 bg-white shadow-xs overflow-hidden"
        >
          <div className="border-b border-emerald-200 bg-emerald-50/70 px-5 py-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <ShieldCheck className="h-5 w-5 text-emerald-700" aria-hidden="true" />
              <div>
                <h2 id="compliance-report-heading" className="text-base font-bold text-emerald-950">
                  Immutable Compliance Report ·{' '}
                  <span className="font-mono">{reportQuery.data.id}</span>
                </h2>
                <p className="text-xs text-emerald-800">
                  Run {reportQuery.data.run_id} · Report SHA-256:{' '}
                  <code className="font-mono">
                    {formatShortHash(reportQuery.data.immutable_sha256)}
                  </code>
                </p>
              </div>
            </div>

            <div className="inline-flex items-center gap-1.5 rounded-full border border-emerald-300 bg-white px-3 py-1 text-xs font-bold text-emerald-800">
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
              Canary Leak Scan: {reportQuery.data.canary_leak_scan.hits_found} hits (
              {reportQuery.data.canary_leak_scan.canaries_planted} planted)
            </div>
          </div>

          <div className="p-5 space-y-5">
            {/* Provenance Summary */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                <div className="text-slate-500 font-medium">Source Snapshot &amp; Hash</div>
                <div className="mt-1 font-mono font-semibold text-slate-900">
                  {reportQuery.data.snapshot_id}
                </div>
                <div className="font-mono text-[11px] text-slate-500">
                  {formatShortHash(reportQuery.data.snapshot_sha256)}
                </div>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                <div className="text-slate-500 font-medium">Policy &amp; Approvers</div>
                <div className="mt-1 font-semibold text-slate-900">
                  {reportQuery.data.policy_name} v{reportQuery.data.policy_version_number}
                </div>
                <div className="text-[11px] text-slate-600">
                  Author: <span className="font-mono">{reportQuery.data.author}</span> · Approvers:{' '}
                  <span className="font-mono">{reportQuery.data.approvers.join(', ')}</span>
                </div>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                <div className="text-slate-500 font-medium">Fuzzy-Page Measurement</div>
                <div className="mt-1 font-semibold text-slate-900">
                  {reportQuery.data.fuzzy_page_report.fuzzy_pages_detected} fuzzy /{' '}
                  {formatNumber(reportQuery.data.fuzzy_page_report.pages_scanned)} pages
                </div>
                <div className="font-mono text-[11px] text-slate-500">
                  {reportQuery.data.fuzzy_page_report.resolution}
                </div>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                <div className="text-slate-500 font-medium">Row Accounting</div>
                <div className="mt-1 font-mono font-semibold text-slate-900">
                  In: {formatNumber(reportQuery.data.rows_in)}
                </div>
                <div className="font-mono text-[11px] text-emerald-700">
                  Out: {formatNumber(reportQuery.data.rows_out)}
                </div>
              </div>
            </div>

            {/* Key Version Refs (IDs Only) */}
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500 flex items-center gap-1.5 mb-2">
                <KeyRound className="h-3.5 w-3.5 text-indigo-600" aria-hidden="true" />
                Envelope Key References (IDs &amp; Versions Only — Zero Key Material)
              </h3>
              <div className="flex flex-wrap gap-2">
                {reportQuery.data.key_versions.map((kv) => (
                  <span
                    key={kv.key_id}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-mono text-slate-800"
                  >
                    <strong>{kv.key_id}</strong> ({kv.purpose} · v{kv.version})
                  </span>
                ))}
              </div>
            </div>

            {/* Column Rules Applied */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500 mb-2">
                  Applied Column De-identification Rules
                </h3>
                <div className="rounded-lg border border-slate-200 overflow-hidden">
                  <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                    <thead className="bg-slate-50 text-[11px] text-slate-500">
                      <tr>
                        <th scope="col" className="px-3 py-2">
                          Column
                        </th>
                        <th scope="col" className="px-3 py-2">
                          Label
                        </th>
                        <th scope="col" className="px-3 py-2">
                          Rule
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {reportQuery.data.column_rules.map((cr, idx) => (
                        <tr key={`${cr.table}-${cr.column}-${idx}`}>
                          <td className="px-3 py-2 font-mono text-slate-900">
                            {cr.table}.{cr.column}
                          </td>
                          <td className="px-3 py-2">
                            <ClassificationBadge label={cr.classification_label} />
                          </td>
                          <td className="px-3 py-2 font-mono font-semibold text-indigo-800">
                            {cr.applied_rule}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500 mb-2">
                  Row-Rule Hit Counts
                </h3>
                <div className="rounded-lg border border-slate-200 overflow-hidden">
                  <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                    <thead className="bg-slate-50 text-[11px] text-slate-500">
                      <tr>
                        <th scope="col" className="px-3 py-2">
                          Table &amp; Expression
                        </th>
                        <th scope="col" className="px-3 py-2">
                          Action
                        </th>
                        <th scope="col" className="px-3 py-2 text-right">
                          Hits
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {reportQuery.data.row_rule_hits.map((hit, idx) => (
                        <tr key={`${hit.table}-${idx}`}>
                          <td className="px-3 py-2">
                            <div className="font-mono font-semibold text-slate-900">
                              {hit.table}
                            </div>
                            <div className="font-mono text-[11px] text-slate-500 break-all">
                              {hit.expression}
                            </div>
                          </td>
                          <td className="px-3 py-2 font-mono text-slate-700">{hit.action}</td>
                          <td className="px-3 py-2 font-mono font-semibold text-right text-slate-900">
                            {formatNumber(hit.rows_matched)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
