import { useState, type FormEvent } from 'react';
import {
  ArrowRight,
  Cloud,
  Database,
  GitBranch,
  HardDrive,
  Layers,
  Plus,
  Server,
} from 'lucide-react';
import {
  useConnections,
  useCreateConnection,
  useCreateSink,
  useSinks,
  useSnapshots,
} from '../api/hooks';
import type { BackupSnapshot, SinkKind, StorageKind } from '../api/types';
import { HealthBadge } from '../components/StatusBadge';
import { useSession } from '../context/SessionContext';
import { formatBytes, formatNumber, formatShortHash } from '../lib/format';

interface ConnectionsSnapshotsScreenProps {
  onInspectSnapshot: (snapshotId: string) => void;
}

const STORAGE_KIND_LABELS: Record<StorageKind, string> = {
  s3: 'Amazon S3 / Compatible',
  azure_blob: 'Azure Blob / ADLS Gen2',
  gcs: 'Google Cloud Storage',
  local_fs: 'Local / Mounted Path',
};

const SINK_KIND_LABELS: Record<SinkKind, string> = {
  clickhouse: 'ClickHouse',
  iceberg: 'Apache Iceberg (SQL Catalog)',
};

export function ConnectionsSnapshotsScreen({ onInspectSnapshot }: ConnectionsSnapshotsScreenProps) {
  const { user } = useSession();
  const canMutate =
    user.role === 'Admin' || user.role === 'Operator' || user.role === 'DataSteward';

  const connectionsQuery = useConnections();
  const sinksQuery = useSinks();
  const snapshotsQuery = useSnapshots();
  const createConnection = useCreateConnection();
  const createSink = useCreateSink();

  const [showConnForm, setShowConnForm] = useState(false);
  const [connName, setConnName] = useState('');
  const [connKind, setConnKind] = useState<StorageKind>('s3');
  const [connUri, setConnUri] = useState('');
  const [connRegion, setConnRegion] = useState('us-east-1');
  const [connSecretRef, setConnSecretRef] = useState('');

  const [showSinkForm, setShowSinkForm] = useState(false);
  const [sinkName, setSinkName] = useState('');
  const [sinkKind, setSinkKind] = useState<SinkKind>('clickhouse');
  const [sinkEndpoint, setSinkEndpoint] = useState('');
  const [sinkNamespace, setSinkNamespace] = useState('');

  const handleCreateConnection = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!connName.trim() || !connUri.trim()) return;
    createConnection.mutate(
      {
        name: connName.trim(),
        kind: connKind,
        uri: connUri.trim(),
        region: connRegion.trim() || undefined,
        secret_ref: connSecretRef.trim() || undefined,
      },
      {
        onSuccess: () => {
          setConnName('');
          setConnUri('');
          setConnSecretRef('');
          setShowConnForm(false);
        },
      },
    );
  };

  const handleCreateSink = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!sinkName.trim() || !sinkEndpoint.trim() || !sinkNamespace.trim()) return;
    createSink.mutate(
      {
        name: sinkName.trim(),
        kind: sinkKind,
        endpoint: sinkEndpoint.trim(),
        default_namespace: sinkNamespace.trim(),
      },
      {
        onSuccess: () => {
          setSinkName('');
          setSinkEndpoint('');
          setSinkNamespace('');
          setShowSinkForm(false);
        },
      },
    );
  };

  const snapshotsByDatabase = (snapshotsQuery.data ?? []).reduce<Record<string, BackupSnapshot[]>>(
    (acc, snap) => {
      const list = acc[snap.database_name] ?? [];
      list.push(snap);
      acc[snap.database_name] = list;
      return acc;
    },
    {},
  );

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        {/* Source Connections */}
        <section
          aria-labelledby="connections-heading"
          className="rounded-xl border border-slate-200 bg-white shadow-xs"
        >
          <div className="flex items-center justify-between gap-4 border-b border-slate-200 px-5 py-4">
            <div className="flex items-center gap-2.5">
              <Cloud className="h-5 w-5 text-indigo-600" aria-hidden="true" />
              <div>
                <h2 id="connections-heading" className="text-base font-semibold text-slate-900">
                  Backup Source Connections
                </h2>
                <p className="text-xs text-slate-500">
                  Object stores and file shares for range-read backup ingestion
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={!canMutate}
              onClick={() => setShowConnForm((prev) => !prev)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Add Source
            </button>
          </div>

          {showConnForm && (
            <form
              onSubmit={handleCreateConnection}
              className="border-b border-slate-200 bg-slate-50 px-5 py-4 space-y-3"
              aria-label="Register backup source connection"
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="conn-name" className="block text-xs font-medium text-slate-700">
                    Connection Name
                  </label>
                  <input
                    id="conn-name"
                    type="text"
                    required
                    value={connName}
                    onChange={(e) => setConnName(e.target.value)}
                    placeholder="e.g. clinical-gcs-archive"
                    className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm"
                  />
                </div>
                <div>
                  <label htmlFor="conn-kind" className="block text-xs font-medium text-slate-700">
                    Storage Provider
                  </label>
                  <select
                    id="conn-kind"
                    value={connKind}
                    onChange={(e) => setConnKind(e.target.value as StorageKind)}
                    className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm"
                  >
                    {(Object.keys(STORAGE_KIND_LABELS) as StorageKind[]).map((kind) => (
                      <option key={kind} value={kind}>
                        {STORAGE_KIND_LABELS[kind]}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor="conn-uri" className="block text-xs font-medium text-slate-700">
                    Backup Location URI
                  </label>
                  <input
                    id="conn-uri"
                    type="text"
                    required
                    value={connUri}
                    onChange={(e) => setConnUri(e.target.value)}
                    placeholder="s3://synthetic-bucket/mssql/backups/"
                    className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm font-mono"
                  />
                </div>
                <div>
                  <label htmlFor="conn-region" className="block text-xs font-medium text-slate-700">
                    Region (optional)
                  </label>
                  <input
                    id="conn-region"
                    type="text"
                    value={connRegion}
                    onChange={(e) => setConnRegion(e.target.value)}
                    className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm"
                  />
                </div>
                <div>
                  <label
                    htmlFor="conn-secret-ref"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Encrypted Secret Ref (ID only)
                  </label>
                  <input
                    id="conn-secret-ref"
                    type="text"
                    value={connSecretRef}
                    onChange={(e) => setConnSecretRef(e.target.value)}
                    placeholder="sec-gcs-readonly-03"
                    className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm font-mono"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowConnForm(false)}
                  className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={createConnection.isPending}
                  className="rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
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
            {(connectionsQuery.data ?? []).map((conn) => (
              <div key={conn.id} className="px-5 py-3.5 flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <HardDrive className="h-4 w-4 text-slate-400 shrink-0" aria-hidden="true" />
                    <span className="text-sm font-semibold text-slate-900">{conn.name}</span>
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-mono text-slate-600">
                      {conn.kind}
                    </span>
                  </div>
                  <div className="mt-1 text-xs font-mono text-slate-600 truncate">{conn.uri}</div>
                  <div className="mt-1 text-xs text-slate-500">
                    Secret Ref: <span className="font-mono">{conn.secret_ref}</span> ·{' '}
                    {conn.snapshot_count} snapshot{conn.snapshot_count === 1 ? '' : 's'}
                  </div>
                </div>
                <HealthBadge status={conn.status} />
              </div>
            ))}
          </div>
        </section>

        {/* Target Sinks */}
        <section
          aria-labelledby="sinks-heading"
          className="rounded-xl border border-slate-200 bg-white shadow-xs"
        >
          <div className="flex items-center justify-between gap-4 border-b border-slate-200 px-5 py-4">
            <div className="flex items-center gap-2.5">
              <Server className="h-5 w-5 text-indigo-600" aria-hidden="true" />
              <div>
                <h2 id="sinks-heading" className="text-base font-semibold text-slate-900">
                  Target Sinks
                </h2>
                <p className="text-xs text-slate-500">
                  ClickHouse clusters and Apache Iceberg SQL catalog lakehouses
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={!canMutate}
              onClick={() => setShowSinkForm((prev) => !prev)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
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
                  <input
                    id="sink-name"
                    type="text"
                    required
                    value={sinkName}
                    onChange={(e) => setSinkName(e.target.value)}
                    placeholder="e.g. iceberg-sandbox"
                    className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm"
                  />
                </div>
                <div>
                  <label htmlFor="sink-kind" className="block text-xs font-medium text-slate-700">
                    Sink Engine
                  </label>
                  <select
                    id="sink-kind"
                    value={sinkKind}
                    onChange={(e) => setSinkKind(e.target.value as SinkKind)}
                    className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm"
                  >
                    {(Object.keys(SINK_KIND_LABELS) as SinkKind[]).map((kind) => (
                      <option key={kind} value={kind}>
                        {SINK_KIND_LABELS[kind]}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label
                    htmlFor="sink-endpoint"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Endpoint / Warehouse URL
                  </label>
                  <input
                    id="sink-endpoint"
                    type="text"
                    required
                    value={sinkEndpoint}
                    onChange={(e) => setSinkEndpoint(e.target.value)}
                    placeholder="s3://synthetic-warehouse/iceberg/"
                    className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm font-mono"
                  />
                </div>
                <div>
                  <label
                    htmlFor="sink-namespace"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Default Database / Namespace
                  </label>
                  <input
                    id="sink-namespace"
                    type="text"
                    required
                    value={sinkNamespace}
                    onChange={(e) => setSinkNamespace(e.target.value)}
                    placeholder="clinical_sandbox"
                    className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm font-mono"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowSinkForm(false)}
                  className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={createSink.isPending}
                  className="rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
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
            {(sinksQuery.data ?? []).map((sink) => (
              <div key={sink.id} className="px-5 py-3.5 flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <Layers className="h-4 w-4 text-slate-400 shrink-0" aria-hidden="true" />
                    <span className="text-sm font-semibold text-slate-900">{sink.name}</span>
                    <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[11px] font-mono text-indigo-700">
                      {sink.kind}
                    </span>
                  </div>
                  <div className="mt-1 text-xs font-mono text-slate-600 truncate">
                    {sink.endpoint}
                  </div>
                  <div className="mt-1 text-xs text-slate-500">
                    Namespace: <span className="font-mono">{sink.default_namespace}</span>
                  </div>
                </div>
                <HealthBadge status={sink.status} />
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* Backup Snapshot Chains */}
      <section
        aria-labelledby="snapshots-heading"
        className="rounded-xl border border-slate-200 bg-white shadow-xs"
      >
        <div className="border-b border-slate-200 px-5 py-4 flex items-center gap-2.5">
          <GitBranch className="h-5 w-5 text-indigo-600" aria-hidden="true" />
          <div>
            <h2 id="snapshots-heading" className="text-base font-semibold text-slate-900">
              Backup Snapshot Chains (Full + Differential)
            </h2>
            <p className="text-xs text-slate-500">
              Discovered backup sets with LSN bounds, stripe counts, and cryptographic SHA-256
              hashes
            </p>
          </div>
        </div>

        <div className="p-5 space-y-5">
          {snapshotsQuery.isLoading && (
            <div className="text-sm text-slate-500">Discovering backup snapshots…</div>
          )}

          {Object.entries(snapshotsByDatabase).map(([dbName, chain]) => (
            <div key={dbName} className="rounded-lg border border-slate-200 bg-slate-50/70 p-4">
              <div className="flex items-center gap-2 mb-3">
                <Database className="h-4 w-4 text-indigo-600" aria-hidden="true" />
                <h3 className="text-sm font-semibold text-slate-900">{dbName}</h3>
                <span className="text-xs text-slate-500">
                  ({chain.length} snapshot{chain.length === 1 ? '' : 's'} in chain)
                </span>
              </div>

              <div className="space-y-2.5">
                {chain.map((snap) => (
                  <div
                    key={snap.id}
                    className={`rounded-lg border bg-white p-3.5 flex flex-wrap items-center justify-between gap-4 ${
                      snap.backup_kind === 'diff' ? 'ml-6 border-indigo-200' : 'border-slate-200'
                    }`}
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`inline-flex items-center rounded-md px-2 py-0.5 text-xs font-semibold uppercase tracking-wide ${
                            snap.backup_kind === 'full'
                              ? 'bg-slate-900 text-white'
                              : 'bg-indigo-100 text-indigo-800'
                          }`}
                        >
                          {snap.backup_kind}
                        </span>
                        <span className="font-mono text-sm font-semibold text-slate-900">
                          {snap.id}
                        </span>
                        {snap.base_snapshot_id && (
                          <span className="text-xs text-slate-500">
                            base: <span className="font-mono">{snap.base_snapshot_id}</span>
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-slate-600 flex flex-wrap gap-x-4 gap-y-1">
                        <span>
                          Size: <strong>{formatBytes(snap.size_bytes)}</strong> ({snap.stripe_count}{' '}
                          stripes)
                        </span>
                        <span>
                          Schema: <strong>{snap.table_count}</strong> tables ·{' '}
                          <strong>{formatNumber(snap.column_count)}</strong> columns
                        </span>
                        <span className="font-mono">
                          LSN {snap.lsn_first} → {snap.lsn_last}
                        </span>
                        <span className="font-mono text-slate-500">
                          SHA-256: {formatShortHash(snap.sha256)}
                        </span>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => onInspectSnapshot(snap.id)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      Inspect Catalog
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
