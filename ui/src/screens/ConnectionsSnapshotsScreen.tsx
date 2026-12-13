import { useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Cloud,
  Database,
  GitBranch,
  HardDrive,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  Server,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  useConnectionDiscovery,
  useConnections,
  useCreateConnection,
  useCreateSink,
  useSinks,
  useSnapshots,
  useTriggerDiscovery,
} from '../api/hooks';
import type { Connection } from '../api/types';
import { OutlinedButton, Select, TextArea, TextInput } from '../components/FormControls';
import type { SnapshotSelection } from '../components/SnapshotPicker';
import { useSession } from '../context/SessionContext';
import { formatShortHash, formatTimestamp } from '../lib/format';

interface ConnectionsSnapshotsScreenProps {
  onInspectSnapshot: (selection: SnapshotSelection) => void;
}

const SOURCE_KINDS = [
  { value: 'mssql-bak', label: 'SQL Server backup (.bak)' },
  { value: 'postgres', label: 'PostgreSQL' },
] as const;

const SINK_KINDS = [
  { value: 'clickhouse', label: 'ClickHouse' },
  { value: 'iceberg', label: 'Apache Iceberg' },
] as const;

/** Parse the free-form `config` object. Secrets never go here: they are referenced by id. */
function parseConfig(text: string): { value?: Record<string, unknown>; error?: string } {
  if (!text.trim()) return { value: {} };
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: 'Config must be a JSON object.' };
    }
    return { value: parsed as Record<string, unknown> };
  } catch {
    return { error: 'Config is not valid JSON.' };
  }
}

function configSummary(config: unknown): string {
  if (config === null || typeof config !== 'object') return '—';
  const entries = Object.entries(config as Record<string, unknown>);
  if (entries.length === 0) return '—';
  return entries
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' · ');
}

export function ConnectionsSnapshotsScreen({ onInspectSnapshot }: ConnectionsSnapshotsScreenProps) {
  const { hasPermission } = useSession();
  // Mirrors the server's granular RBAC for POST /connections and POST /sinks.
  const canRegister = hasPermission('connections:manage');

  const connectionsQuery = useConnections();
  const sinksQuery = useSinks();
  const createConnection = useCreateConnection();
  const createSink = useCreateSink();

  const [showConnForm, setShowConnForm] = useState(false);
  const [connName, setConnName] = useState('');
  const [connKind, setConnKind] = useState<string>(SOURCE_KINDS[0].value);
  const [connConfig, setConnConfig] = useState('{\n  "uri": ""\n}');
  const [connSecretId, setConnSecretId] = useState('');
  const [connError, setConnError] = useState<string | null>(null);

  const [showSinkForm, setShowSinkForm] = useState(false);
  const [sinkName, setSinkName] = useState('');
  const [sinkKind, setSinkKind] = useState<string>(SINK_KINDS[0].value);
  const [sinkUrl, setSinkUrl] = useState('');
  const [sinkConfig, setSinkConfig] = useState('{}');
  const [sinkSecretId, setSinkSecretId] = useState('');
  const [sinkError, setSinkError] = useState<string | null>(null);

  const handleCreateConnection = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const config = parseConfig(connConfig);
    if (config.error) {
      setConnError(config.error);
      return;
    }
    setConnError(null);
    createConnection.mutate(
      {
        name: connName.trim(),
        kind: connKind,
        config: config.value,
        secret_id: connSecretId.trim() || null,
      },
      {
        onSuccess: () => {
          setConnName('');
          setConnSecretId('');
          setShowConnForm(false);
        },
        onError: (err) => setConnError(errorMessage(err)),
      },
    );
  };

  const handleCreateSink = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const config = parseConfig(sinkConfig);
    if (config.error) {
      setSinkError(config.error);
      return;
    }
    setSinkError(null);
    createSink.mutate(
      {
        name: sinkName.trim(),
        kind: sinkKind,
        config: config.value,
        object_store_url: sinkUrl.trim() || null,
        secret_id: sinkSecretId.trim() || null,
      },
      {
        onSuccess: () => {
          setSinkName('');
          setSinkUrl('');
          setSinkSecretId('');
          setShowSinkForm(false);
        },
        onError: (err) => setSinkError(errorMessage(err)),
      },
    );
  };

  return (
    <div className="space-y-6">
      {!canRegister && (
        <p role="note" className="text-xs text-slate-500">
          Registering sources and sinks requires the Operator or Admin role.
        </p>
      )}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <section
          aria-labelledby="connections-heading"
          className="rounded-xl border border-slate-200 bg-white shadow-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 sm:px-5 py-3.5 sm:py-4">
            <div className="flex items-center gap-2.5 min-w-0">
              <Cloud className="h-5 w-5 text-indigo-600 shrink-0" aria-hidden="true" />
              <div className="min-w-0">
                <h2 id="connections-heading" className="text-base font-semibold text-slate-900">
                  Source Connections
                </h2>
                <p className="text-xs text-slate-500">Backups and databases unbak reads from</p>
              </div>
            </div>
            <button
              type="button"
              disabled={!canRegister}
              onClick={() => setShowConnForm((prev) => !prev)}
              className="inline-flex items-center gap-1.5 rounded-full bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 whitespace-nowrap shrink-0 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Add Source
            </button>
          </div>

          {showConnForm && (
            <form
              onSubmit={handleCreateConnection}
              className="border-b border-slate-200 bg-slate-50 px-5 py-4 space-y-3"
              aria-label="Register source connection"
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="conn-name" className="block text-xs font-medium text-slate-700">
                    Connection Name
                  </label>
                  <TextInput
                    id="conn-name"
                    type="text"
                    required
                    value={connName}
                    onChange={(e) => setConnName(e.target.value)}
                    placeholder="e.g. clinical-gcs-archive"
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
                  />
                </div>
                <div>
                  <label htmlFor="conn-kind" className="block text-xs font-medium text-slate-700">
                    Source Kind
                  </label>
                  <Select
                    id="conn-kind"
                    value={connKind}
                    onChange={(e) => setConnKind(e.target.value)}
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
                  >
                    {SOURCE_KINDS.map((k) => (
                      <option key={k.value} value={k.value}>
                        {k.label}
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor="conn-config" className="block text-xs font-medium text-slate-700">
                    Config (JSON, no secrets)
                  </label>
                  <TextArea
                    id="conn-config"
                    rows={3}
                    value={connConfig}
                    onChange={(e) => setConnConfig(e.target.value)}
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label
                    htmlFor="conn-secret-id"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Secret ID (optional, from Keys)
                  </label>
                  <TextInput
                    id="conn-secret-id"
                    type="text"
                    value={connSecretId}
                    onChange={(e) => setConnSecretId(e.target.value)}
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                  />
                </div>
              </div>
              {connError && (
                <div role="alert" className="text-xs text-rose-700">
                  {connError}
                </div>
              )}
              <div className="flex justify-end gap-2">
                <OutlinedButton
                  onClick={() => setShowConnForm(false)}
                  className="rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                >
                  Cancel
                </OutlinedButton>
                <button
                  type="submit"
                  disabled={createConnection.isPending}
                  className="rounded-full bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                >
                  Save Source Connection
                </button>
              </div>
            </form>
          )}

          <div className="divide-y divide-slate-100">
            {connectionsQuery.isLoading && (
              <div className="px-5 py-6 text-sm text-slate-500">Loading connections…</div>
            )}
            {connectionsQuery.error && (
              <div role="alert" className="px-5 py-4 text-sm text-rose-700">
                {errorMessage(connectionsQuery.error)}
              </div>
            )}
            {(connectionsQuery.data ?? []).map((conn) => (
              <div key={conn.id} className="px-5 py-3.5">
                <div className="flex items-center gap-2">
                  <HardDrive className="h-4 w-4 text-slate-400 shrink-0" aria-hidden="true" />
                  <span className="text-sm font-semibold text-slate-900">{conn.name}</span>
                  <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-mono text-slate-600">
                    {conn.kind}
                  </span>
                </div>
                <div className="mt-1 text-xs font-mono text-slate-600 truncate">
                  {configSummary(conn.config)}
                </div>
                {conn.secret_id && (
                  <div className="mt-1 text-xs text-slate-500">
                    Secret: <span className="font-mono">{conn.secret_id}</span>
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>

        <section
          aria-labelledby="sinks-heading"
          className="rounded-xl border border-slate-200 bg-white shadow-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 sm:px-5 py-3.5 sm:py-4">
            <div className="flex items-center gap-2.5 min-w-0">
              <Server className="h-5 w-5 text-indigo-600 shrink-0" aria-hidden="true" />
              <div className="min-w-0">
                <h2 id="sinks-heading" className="text-base font-semibold text-slate-900">
                  Target Sinks
                </h2>
                <p className="text-xs text-slate-500">ClickHouse and Apache Iceberg destinations</p>
              </div>
            </div>
            <button
              type="button"
              disabled={!canRegister}
              onClick={() => setShowSinkForm((prev) => !prev)}
              className="inline-flex items-center gap-1.5 rounded-full bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 whitespace-nowrap shrink-0 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Add Sink
            </button>
          </div>

          {showSinkForm && (
            <form
              onSubmit={handleCreateSink}
              className="border-b border-slate-200 bg-slate-50 px-5 py-4 space-y-3"
              aria-label="Register target sink"
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="sink-name" className="block text-xs font-medium text-slate-700">
                    Sink Name
                  </label>
                  <TextInput
                    id="sink-name"
                    type="text"
                    required
                    value={sinkName}
                    onChange={(e) => setSinkName(e.target.value)}
                    placeholder="e.g. iceberg-sandbox"
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
                  />
                </div>
                <div>
                  <label htmlFor="sink-kind" className="block text-xs font-medium text-slate-700">
                    Sink Engine
                  </label>
                  <Select
                    id="sink-kind"
                    value={sinkKind}
                    onChange={(e) => setSinkKind(e.target.value)}
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
                  >
                    {SINK_KINDS.map((k) => (
                      <option key={k.value} value={k.value}>
                        {k.label}
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor="sink-url" className="block text-xs font-medium text-slate-700">
                    Object Store URL (optional)
                  </label>
                  <TextInput
                    id="sink-url"
                    type="text"
                    value={sinkUrl}
                    onChange={(e) => setSinkUrl(e.target.value)}
                    placeholder="s3://synthetic-warehouse/iceberg/"
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor="sink-config" className="block text-xs font-medium text-slate-700">
                    Sink Config (JSON, no secrets)
                  </label>
                  <TextArea
                    id="sink-config"
                    rows={2}
                    value={sinkConfig}
                    onChange={(e) => setSinkConfig(e.target.value)}
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label
                    htmlFor="sink-secret-id"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Secret ID (optional, from Keys)
                  </label>
                  <TextInput
                    id="sink-secret-id"
                    type="text"
                    value={sinkSecretId}
                    onChange={(e) => setSinkSecretId(e.target.value)}
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                  />
                </div>
              </div>
              {sinkError && (
                <div role="alert" className="text-xs text-rose-700">
                  {sinkError}
                </div>
              )}
              <div className="flex justify-end gap-2">
                <OutlinedButton
                  onClick={() => setShowSinkForm(false)}
                  className="rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                >
                  Cancel
                </OutlinedButton>
                <button
                  type="submit"
                  disabled={createSink.isPending}
                  className="rounded-full bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                >
                  Save Sink
                </button>
              </div>
            </form>
          )}

          <div className="divide-y divide-slate-100">
            {sinksQuery.isLoading && (
              <div className="px-5 py-6 text-sm text-slate-500">Loading sinks…</div>
            )}
            {sinksQuery.error && (
              <div role="alert" className="px-5 py-4 text-sm text-rose-700">
                {errorMessage(sinksQuery.error)}
              </div>
            )}
            {(sinksQuery.data ?? []).map((sink) => (
              <div key={sink.id} className="px-5 py-3.5">
                <div className="flex items-center gap-2">
                  <Layers className="h-4 w-4 text-slate-400 shrink-0" aria-hidden="true" />
                  <span className="text-sm font-semibold text-slate-900">{sink.name}</span>
                  <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[11px] font-mono text-indigo-700">
                    {sink.kind}
                  </span>
                </div>
                {sink.object_store_url && (
                  <div className="mt-1 text-xs font-mono text-slate-600 truncate">
                    {sink.object_store_url}
                  </div>
                )}
                <div className="mt-1 text-xs font-mono text-slate-500 truncate">
                  {configSummary(sink.config)}
                </div>
                {sink.secret_id && (
                  <div className="mt-1 text-xs text-slate-500">
                    Secret: <span className="font-mono">{sink.secret_id}</span>
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      </div>

      <section
        aria-labelledby="snapshots-heading"
        className="rounded-xl border border-slate-200 bg-white shadow-xs"
      >
        <div className="border-b border-slate-200 px-4 sm:px-5 py-4 flex items-center gap-2.5">
          <GitBranch className="h-5 w-5 text-indigo-600 shrink-0" aria-hidden="true" />
          <div>
            <h2 id="snapshots-heading" className="text-base font-semibold text-slate-900">
              Discovered Snapshots
            </h2>
            <p className="text-xs text-slate-500">Backup sets and database snapshots per source</p>
          </div>
        </div>
        <div className="p-4 sm:p-5 space-y-4">
          {(connectionsQuery.data ?? []).map((conn) => (
            <ConnectionSnapshots
              key={conn.id}
              connection={conn}
              canManage={canRegister}
              onInspect={onInspectSnapshot}
            />
          ))}
        </div>
      </section>
    </div>
  );
}

function ConnectionSnapshots({
  connection,
  canManage,
  onInspect,
}: {
  connection: Connection;
  canManage: boolean;
  onInspect: (selection: SnapshotSelection) => void;
}) {
  const snapshotsQuery = useSnapshots(connection.id);
  const discoveryQuery = useConnectionDiscovery(connection.id);
  const triggerDiscovery = useTriggerDiscovery(connection.id);
  const [triggerError, setTriggerError] = useState<string | null>(null);

  const snapshots = [...(snapshotsQuery.data ?? [])].sort((a, b) =>
    a.discovered_at.localeCompare(b.discovered_at),
  );

  const discovery = discoveryQuery.data;
  const latestJob = discovery?.latest_job ?? null;
  const isQueued = latestJob?.status === 'queued';
  const isRunning = latestJob?.status === 'running';
  const isActive = isQueued || isRunning;
  const isFailed = latestJob?.status === 'failed';
  const lastCompletedAt = discovery?.last_completed_at ?? null;
  const canTrigger = canManage && !isActive && !triggerDiscovery.isPending;

  const handleTriggerDiscovery = () => {
    setTriggerError(null);
    triggerDiscovery.mutate(undefined, {
      onError: (err) => setTriggerError(errorMessage(err)),
    });
  };

  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5 mb-3">
        <div className="flex items-center gap-2 min-w-0">
          <Database className="h-4 w-4 text-indigo-600 shrink-0" aria-hidden="true" />
          <h3 className="text-sm font-semibold text-slate-900 truncate">{connection.name}</h3>
          <span className="text-xs text-slate-500 whitespace-nowrap">
            ({snapshots.length} snapshot{snapshots.length === 1 ? '' : 's'})
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          {isActive ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-700">
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              {isRunning ? 'Discovering…' : 'Discovery queued…'}
            </span>
          ) : isFailed ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-200 bg-rose-50 px-2.5 py-0.5 text-xs font-medium text-rose-700">
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
              Discovery failed
            </span>
          ) : lastCompletedAt ? (
            <span className="text-xs text-slate-500">
              Last synced {formatTimestamp(lastCompletedAt)}
            </span>
          ) : (
            <span className="text-xs text-slate-500">Never scanned</span>
          )}
          <OutlinedButton
            disabled={!canTrigger}
            onClick={handleTriggerDiscovery}
            aria-label={`Refresh snapshots for ${connection.name}`}
            title={
              !canManage
                ? 'Requires Operator or Admin role to trigger discovery'
                : isActive
                  ? 'Snapshot discovery is already in progress'
                  : undefined
            }
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isActive || triggerDiscovery.isPending ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            Refresh Snapshots
          </OutlinedButton>
        </div>
      </div>

      {isActive && (
        <div
          role="status"
          className="mb-3 flex items-center gap-2 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-xs text-indigo-900"
        >
          <Loader2
            className="h-3.5 w-3.5 animate-spin text-indigo-600 shrink-0"
            aria-hidden="true"
          />
          <span>
            {isRunning
              ? 'Worker is scanning this source for snapshots. New snapshots will appear automatically.'
              : 'Snapshot discovery job queued for a worker. Snapshots will appear automatically when complete.'}
          </span>
        </div>
      )}

      {(isFailed || triggerError) && (
        <div
          role="alert"
          className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-900"
        >
          <div className="flex items-start gap-2 min-w-0">
            <AlertTriangle className="h-4 w-4 text-rose-600 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="min-w-0">
              <div className="font-semibold">Snapshot discovery failed</div>
              <p className="mt-0.5 text-rose-800 break-words">
                {triggerError ?? latestJob?.error_detail ?? 'Worker could not scan this source.'}
              </p>
            </div>
          </div>
          <OutlinedButton
            disabled={!canTrigger}
            onClick={handleTriggerDiscovery}
            aria-label={`Retry discovery for ${connection.name}`}
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            Retry Discovery
          </OutlinedButton>
        </div>
      )}

      {snapshotsQuery.isLoading && <div className="text-xs text-slate-500">Loading…</div>}
      {snapshotsQuery.error && (
        <div role="alert" className="text-xs text-rose-700">
          {errorMessage(snapshotsQuery.error)}
        </div>
      )}

      {!snapshotsQuery.isLoading && !snapshotsQuery.error && snapshots.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-300 bg-white px-5 py-6 text-center">
          <div className="mx-auto mb-2.5 flex h-9 w-9 items-center justify-center rounded-full bg-indigo-50 text-indigo-600">
            <Database className="h-4 w-4" aria-hidden="true" />
          </div>
          <p className="text-sm font-semibold text-slate-900">No snapshots discovered yet</p>
          <p className="mt-1 text-xs text-slate-500 max-w-md mx-auto">
            {isActive
              ? 'A worker is scanning this source. Discovered snapshots will appear here automatically.'
              : 'Run snapshot discovery to scan this source and unlock catalog inspection.'}
          </p>
          <div className="mt-4">
            <button
              type="button"
              disabled={!canTrigger}
              onClick={handleTriggerDiscovery}
              aria-label={`Discover snapshots for ${connection.name}`}
              title={
                !canManage
                  ? 'Requires Operator or Admin role to trigger discovery'
                  : isActive
                    ? 'Snapshot discovery is already in progress'
                    : undefined
              }
              className="inline-flex items-center gap-1.5 rounded-full bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${isActive || triggerDiscovery.isPending ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              {isActive ? 'Discovery in progress…' : 'Discover Snapshots'}
            </button>
          </div>
        </div>
      ) : (
        <ul className="space-y-2">
          {snapshots.map((snap) => (
            <li
              key={snap.id}
              className="rounded-lg border border-slate-200 bg-white p-3 flex flex-wrap items-center justify-between gap-4"
            >
              <div className="space-y-1 min-w-0">
                <div className="font-mono text-sm font-semibold text-slate-900 break-all sm:break-normal">
                  {snap.snapshot_key}
                </div>
                <div className="text-xs text-slate-600 flex flex-wrap gap-x-4 gap-y-1">
                  {snap.database_name && (
                    <span>
                      Database: <strong>{snap.database_name}</strong>
                    </span>
                  )}
                  {snap.backup_lsn && <span className="font-mono">LSN {snap.backup_lsn}</span>}
                  {snap.content_hash && (
                    <span className="font-mono text-slate-500">
                      Hash: {formatShortHash(snap.content_hash)}
                    </span>
                  )}
                  <span>Discovered {new Date(snap.discovered_at).toLocaleString()}</span>
                </div>
              </div>
              <OutlinedButton
                onClick={() => onInspect({ connectionId: connection.id, snapshotId: snap.id })}
                aria-label={`Inspect catalog of ${snap.snapshot_key}`}
                className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0"
              >
                Inspect Catalog
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </OutlinedButton>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
