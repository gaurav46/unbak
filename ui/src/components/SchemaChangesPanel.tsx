import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ExternalLink,
  GitCompareArrows,
  Search,
  ShieldAlert,
  X,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import { usePipelines, useResolveSchemaChange, useSchemaChanges } from '../api/hooks';
import type {
  SchemaChange,
  SchemaChangeKind,
  SchemaChangeSeverity,
  SchemaChangeStatus,
} from '../api/types';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useSession } from '../context/SessionContext';
import { AsyncSection } from './AsyncSection';
import { EmptyState } from './EmptyState';
import { Checkbox, OutlinedButton, Select, TextInput } from './FormControls';
import { ScrollableRegion } from './ScrollableRegion';

export function formatChangeKindLabel(kind: SchemaChangeKind): string {
  switch (kind) {
    case 'table_added':
      return 'Table Added';
    case 'table_removed':
      return 'Table Removed';
    case 'column_added':
      return 'Column Added';
    case 'column_removed':
      return 'Column Removed';
    case 'type_changed':
      return 'Type Changed';
    case 'nullability_changed':
      return 'Nullability Changed';
    case 'primary_key_changed':
      return 'PK Changed';
  }
}

export function formatShortDriftBadgeLabel(kind: SchemaChangeKind): string {
  switch (kind) {
    case 'table_added':
      return 'Table added';
    case 'table_removed':
      return 'Table removed';
    case 'column_added':
      return 'Added';
    case 'column_removed':
      return 'Removed';
    case 'type_changed':
      return 'Type changed';
    case 'nullability_changed':
      return 'Nullability';
    case 'primary_key_changed':
      return 'PK changed';
  }
}

export function SchemaDriftInlineBadge({ change }: { change: SchemaChange }) {
  const isBreaking = change.severity === 'breaking';
  const title = change.details
    ? `${formatChangeKindLabel(change.change_kind)}: ${change.details}`
    : formatChangeKindLabel(change.change_kind);

  return (
    <span
      data-testid={`drift-badge-${change.change_kind}`}
      title={title}
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap ${
        isBreaking
          ? 'border-rose-300 bg-rose-50 text-rose-800'
          : 'border-amber-300 bg-amber-50 text-amber-900'
      }`}
    >
      <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
      {formatShortDriftBadgeLabel(change.change_kind)}
    </span>
  );
}

interface SchemaChangesPanelProps {
  connectionId: string | null;
  snapshotId: string | null;
  onOpenPolicy?: (policyId: string, tableKey?: string) => void;
}

export function SchemaChangesPanel({
  connectionId,
  snapshotId,
  onOpenPolicy,
}: SchemaChangesPanelProps) {
  const { hasPermission } = useSession();
  const canAuthorPolicies = hasPermission('policies:author');
  const announce = useLiveAnnounce();

  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | SchemaChangeStatus>('all');
  const [severityFilter, setSeverityFilter] = useState<'all' | SchemaChangeSeverity>('all');
  const [breakingOnly, setBreakingOnly] = useState(false);

  const [acknowledgingId, setAcknowledgingId] = useState<string | null>(null);
  const [ackNote, setAckNote] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);

  const changesQuery = useSchemaChanges({
    connection_id: connectionId,
    snapshot_id: snapshotId,
    enabled: Boolean(connectionId || snapshotId),
  });
  const pipelinesQuery = usePipelines();
  const resolveMutation = useResolveSchemaChange();

  const allChanges = useMemo(() => changesQuery.data ?? [], [changesQuery.data]);

  const unresolvedCount = useMemo(
    () => allChanges.filter((c) => c.status === 'unresolved').length,
    [allChanges],
  );
  const unresolvedBreakingCount = useMemo(
    () => allChanges.filter((c) => c.status === 'unresolved' && c.severity === 'breaking').length,
    [allChanges],
  );

  const blockingPipelinesCount = useMemo(() => {
    if (!connectionId || !pipelinesQuery.data) return 0;
    return pipelinesQuery.data.filter((pipe) => {
      if (pipe.connection_id !== connectionId) return false;
      if (pipe.drift_policy === 'block_all') return unresolvedCount > 0;
      if (pipe.drift_policy === 'block_breaking') return unresolvedBreakingCount > 0;
      return false;
    }).length;
  }, [connectionId, pipelinesQuery.data, unresolvedCount, unresolvedBreakingCount]);

  const filteredChanges = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    return allChanges.filter((c) => {
      if (statusFilter !== 'all' && c.status !== statusFilter) return false;
      if (breakingOnly && c.severity !== 'breaking') return false;
      if (severityFilter !== 'all' && c.severity !== severityFilter) return false;
      if (!term) return true;
      const haystack = [
        `${c.schema_name}.${c.table_name}`,
        c.column_name ?? '',
        formatChangeKindLabel(c.change_kind),
        c.previous_native_type ?? '',
        c.new_native_type ?? '',
        c.details,
        c.resolution_note ?? '',
        ...c.affected_policies.map((p) => `${p.policy_name} v${p.policy_version}`),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(term);
    });
  }, [allChanges, searchTerm, statusFilter, severityFilter, breakingOnly]);

  const handleConfirmAcknowledge = (change: SchemaChange) => {
    setActionError(null);
    resolveMutation.mutate(
      {
        id: change.id,
        body: {
          status: 'acknowledged',
          note: ackNote.trim() ? ackNote.trim() : null,
        },
      },
      {
        onSuccess: () => {
          setAcknowledgingId(null);
          setAckNote('');
          const target = change.column_name
            ? `${change.schema_name}.${change.table_name}.${change.column_name}`
            : `${change.schema_name}.${change.table_name}`;
          announce(`Acknowledged schema change on ${target}`);
        },
        onError: (err) => {
          setActionError(errorMessage(err));
        },
      },
    );
  };

  return (
    <section
      aria-labelledby="schema-changes-heading"
      className="rounded-xl border border-slate-200 bg-white shadow-xs overflow-hidden"
    >
      {/* Card Header */}
      <div className="border-b border-slate-200 px-5 py-4 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2
              id="schema-changes-heading"
              className="text-base font-semibold text-slate-900 flex items-center gap-2"
            >
              <GitCompareArrows className="h-4 w-4 text-indigo-600" aria-hidden="true" />
              Schema Changes
            </h2>
            <p className="text-xs text-slate-600 mt-0.5">
              Tracked structural drift between snapshot revisions with impacted policies and
              pipeline gate status.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {blockingPipelinesCount > 0 ? (
              <span
                data-testid="blocking-pipelines-pill"
                className="inline-flex items-center gap-1.5 rounded-full border border-rose-300 bg-rose-50 px-3 py-1 text-xs font-semibold text-rose-800"
              >
                <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Blocking {blockingPipelinesCount} pipeline run(s)
              </span>
            ) : unresolvedBreakingCount > 0 ? (
              <span
                data-testid="unresolved-breaking-pill"
                className="inline-flex items-center gap-1.5 rounded-full border border-rose-300 bg-rose-50 px-3 py-1 text-xs font-semibold text-rose-800"
              >
                <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                {unresolvedBreakingCount} unresolved breaking change(s)
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-300 bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-800">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                {unresolvedCount === 0
                  ? 'No unresolved drift'
                  : `${unresolvedCount} non-breaking change(s)`}
              </span>
            )}
          </div>
        </div>

        {/* Filter Toolbar */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-0 w-full sm:w-auto sm:min-w-[220px]">
            <Search
              className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400"
              aria-hidden="true"
            />
            <TextInput
              type="search"
              aria-label="Filter schema changes"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Filter by table, column, policy, or detail…"
              className="w-full rounded-md pl-8 pr-3 py-1.5 text-sm"
            />
          </div>

          <Select
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'all' | SchemaChangeStatus)}
            className="rounded-md px-2.5 py-1.5 text-xs font-medium"
          >
            <option value="all">All statuses</option>
            <option value="unresolved">Unresolved</option>
            <option value="acknowledged">Acknowledged</option>
            <option value="resolved">Resolved</option>
          </Select>

          <Select
            aria-label="Filter by severity"
            value={severityFilter}
            onChange={(e) => setSeverityFilter(e.target.value as 'all' | SchemaChangeSeverity)}
            className="rounded-md px-2.5 py-1.5 text-xs font-medium"
          >
            <option value="all">All severities</option>
            <option value="breaking">Breaking</option>
            <option value="non_breaking">Non-breaking</option>
          </Select>

          <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
            <Checkbox
              checked={breakingOnly}
              onChange={(e) => setBreakingOnly(e.target.checked)}
            />
            Breaking only
          </label>
        </div>

        {actionError && (
          <div
            role="alert"
            className="rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-800"
          >
            {actionError}
          </div>
        )}
      </div>

      {/* Triage Table */}
      <div className="p-0">
        {!snapshotId && !connectionId ? (
          <div className="p-6">
            <EmptyState
              compact
              icon={<GitCompareArrows className="h-4 w-4" />}
              title="Select a snapshot."
              description="Choose a source connection and snapshot above to review schema changes."
            />
          </div>
        ) : (
          <AsyncSection
            isLoading={changesQuery.isLoading}
            error={changesQuery.error}
            isEmpty={allChanges.length === 0}
            onRetry={() => void changesQuery.refetch()}
            isRetrying={changesQuery.isFetching}
            loadingLabel="Loading schema changes…"
            loadingClassName="px-5 py-8 text-xs"
            errorTitle="Unable to load schema changes."
            empty={
              <div className="p-6">
                <EmptyState
                  compact
                  icon={<CheckCircle2 className="h-4 w-4 text-emerald-600" />}
                  title="No schema changes detected"
                  description="This snapshot matches its baseline schema (or is the first snapshot for this connection)."
                />
              </div>
            }
          >
            {filteredChanges.length === 0 ? (
              <div className="px-5 py-8 text-sm text-slate-500">
                No schema changes match the current filters.
              </div>
            ) : (
              <ScrollableRegion axis="x" ariaLabel="Schema changes table">
                <table className="w-full min-w-[920px] border-collapse text-left">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      <th className="px-4 py-2.5">Change</th>
                      <th className="px-4 py-2.5">Table &amp; Column</th>
                      <th className="px-4 py-2.5">Details</th>
                      <th className="px-4 py-2.5">Impacted Policy</th>
                      <th className="px-4 py-2.5">Status</th>
                      <th className="px-4 py-2.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-xs">
                    {filteredChanges.map((change) => {
                      const isBreaking = change.severity === 'breaking';
                      const tableKey = `${change.schema_name}.${change.table_name}`;
                      const primaryPolicy = change.affected_policies[0];
                      const isAcknowledging = acknowledgingId === change.id;

                      return (
                        <tr key={change.id} className="bg-white hover:bg-slate-50 align-top">
                          {/* Change */}
                          <td className="px-4 py-3 whitespace-nowrap">
                            <div className="flex flex-col items-start gap-1">
                              <span
                                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${
                                  isBreaking
                                    ? 'border-rose-300 bg-rose-50 text-rose-800'
                                    : 'border-slate-300 bg-slate-100 text-slate-700'
                                }`}
                              >
                                {isBreaking ? 'Breaking' : 'Non-breaking'}
                              </span>
                              <span className="font-semibold text-slate-900">
                                {formatChangeKindLabel(change.change_kind)}
                              </span>
                            </div>
                          </td>

                          {/* Table & Column */}
                          <td className="px-4 py-3">
                            <div className="font-mono text-xs text-slate-600">{tableKey}</div>
                            {change.column_name ? (
                              <div className="font-mono text-xs font-semibold text-slate-900 mt-0.5">
                                {change.column_name}
                              </div>
                            ) : (
                              <div className="text-[11px] text-slate-500 mt-0.5">Table-level</div>
                            )}
                          </td>

                          {/* Details */}
                          <td className="px-4 py-3">
                            <ChangeDetails change={change} />
                          </td>

                          {/* Impacted Policy */}
                          <td className="px-4 py-3">
                            {change.affected_policies.length === 0 ? (
                              <span className="text-slate-500">None (deny-by-default)</span>
                            ) : (
                              <div className="flex flex-col items-start gap-1">
                                {change.affected_policies.map((pol) => (
                                  <button
                                    key={`${pol.policy_id}-${pol.policy_version}`}
                                    type="button"
                                    onClick={() => onOpenPolicy?.(pol.policy_id, tableKey)}
                                    className="inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-900 hover:bg-indigo-100 transition-colors text-left"
                                  >
                                    <span>{pol.policy_name}</span>
                                    <span className="font-mono text-[10px] text-indigo-700">
                                      v{pol.policy_version}
                                    </span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </td>

                          {/* Status */}
                          <td className="px-4 py-3">
                            <StatusPill status={change.status} />
                            {change.resolution_note && (
                              <p
                                className="mt-1 max-w-[220px] text-[11px] text-slate-500 line-clamp-2"
                                title={change.resolution_note}
                              >
                                {change.resolution_note}
                              </p>
                            )}
                          </td>

                          {/* Actions */}
                          <td className="px-4 py-3 text-right">
                            {isAcknowledging ? (
                              <div className="inline-flex flex-col items-end gap-1.5 min-w-[220px]">
                                <TextInput
                                  type="text"
                                  aria-label={`Acknowledgement note for ${change.column_name ?? tableKey}`}
                                  value={ackNote}
                                  onChange={(e) => setAckNote(e.target.value)}
                                  placeholder="Optional triage note…"
                                  className="w-full rounded-md px-2 py-1 text-xs"
                                />
                                <div className="flex items-center gap-1.5">
                                  <OutlinedButton
                                    tone="primary"
                                    disabled={resolveMutation.isPending}
                                    onClick={() => handleConfirmAcknowledge(change)}
                                    className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-semibold"
                                  >
                                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                                    Confirm
                                  </OutlinedButton>
                                  <OutlinedButton
                                    tone="neutral"
                                    disabled={resolveMutation.isPending}
                                    onClick={() => {
                                      setAcknowledgingId(null);
                                      setAckNote('');
                                    }}
                                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs"
                                  >
                                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                                    Cancel
                                  </OutlinedButton>
                                </div>
                              </div>
                            ) : (
                              <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                                {primaryPolicy && onOpenPolicy && (
                                  <OutlinedButton
                                    tone="primary"
                                    onClick={() =>
                                      onOpenPolicy(primaryPolicy.policy_id, tableKey)
                                    }
                                    className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-semibold whitespace-nowrap"
                                  >
                                    <ExternalLink className="h-3 w-3" aria-hidden="true" />
                                    Open in Policy
                                  </OutlinedButton>
                                )}
                                {change.status === 'unresolved' && canAuthorPolicies && (
                                  <OutlinedButton
                                    tone="neutral"
                                    onClick={() => {
                                      setActionError(null);
                                      setAcknowledgingId(change.id);
                                      setAckNote('');
                                    }}
                                    className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-semibold whitespace-nowrap"
                                  >
                                    Acknowledge
                                  </OutlinedButton>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </ScrollableRegion>
            )}
          </AsyncSection>
        )}
      </div>
    </section>
  );
}

function ChangeDetails({ change }: { change: SchemaChange }) {
  const prevType = change.previous_native_type ?? change.previous_logical_type ?? null;
  const nextType = change.new_native_type ?? change.new_logical_type ?? null;

  if (change.change_kind === 'type_changed' && prevType && nextType) {
    return (
      <div className="inline-flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-700 line-through">
          {prevType}
        </span>
        <ArrowRight className="h-3 w-3 text-slate-400 shrink-0" aria-hidden="true" />
        <span className="rounded bg-indigo-50 px-1.5 py-0.5 font-semibold text-indigo-900">
          {nextType}
        </span>
      </div>
    );
  }
  if (change.change_kind === 'nullability_changed') {
    const prevNull = change.previous_nullable ? 'NULL' : 'NOT NULL';
    const nextNull = change.new_nullable ? 'NULL' : 'NOT NULL';
    return (
      <div className="inline-flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-700 line-through">
          {prevNull}
        </span>
        <ArrowRight className="h-3 w-3 text-slate-400 shrink-0" aria-hidden="true" />
        <span className="rounded bg-indigo-50 px-1.5 py-0.5 font-semibold text-indigo-900">
          {nextNull}
        </span>
      </div>
    );
  }
  if (change.change_kind === 'column_removed' && prevType) {
    return (
      <div className="inline-flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
        <span className="rounded bg-rose-50 px-1.5 py-0.5 text-rose-800 line-through">
          {prevType}
          {change.previous_nullable === true ? ' NULL' : change.previous_nullable === false ? ' NOT NULL' : ''}
        </span>
        <ArrowRight className="h-3 w-3 text-slate-400 shrink-0" aria-hidden="true" />
        <span className="font-sans font-semibold text-rose-700">Removed</span>
      </div>
    );
  }
  if (change.change_kind === 'column_added' && nextType) {
    return (
      <div className="inline-flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
        <span className="font-sans font-medium text-emerald-800">Added:</span>
        <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-emerald-900">
          {nextType}
          {change.new_nullable === true ? ' NULL' : change.new_nullable === false ? ' NOT NULL' : ''}
        </span>
      </div>
    );
  }
  return <span className="text-slate-700">{change.details || '—'}</span>;
}

function StatusPill({ status }: { status: SchemaChangeStatus }) {
  if (status === 'unresolved') {
    return (
      <span className="inline-flex items-center rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
        Unresolved
      </span>
    );
  }
  if (status === 'acknowledged') {
    return (
      <span className="inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-800">
        Acknowledged
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
      Resolved
    </span>
  );
}
