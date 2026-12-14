import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cloud,
  Database,
  GitBranch,
  HardDrive,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  Server,
  X,
} from 'lucide-react';
import { apiCall, errorMessage } from '../api/client';
import {
  useConnections,
  useCreateConnection,
  useCreateSink,
  useDiscoveryJobs,
  useKeys,
  usePolicies,
  useSinks,
  useSnapshots,
  useTriggerDiscovery,
} from '../api/hooks';
import type { Connection, DiscoveryJob, SecretRef } from '../api/types';
import type { ScreenId } from '../components/AppShell';
import { CreateSecretDialog } from '../components/CreateSecretDialog';
import { EmptyState } from '../components/EmptyState';
import { OutlinedButton, Select, TextArea, TextInput } from '../components/FormControls';
import { InlineDisclosure } from '../components/InlineDisclosure';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import type { SnapshotSelection } from '../components/SnapshotPicker';
import { useSession } from '../context/SessionContext';
import { formatShortHash } from '../lib/format';

interface ConnectionsSnapshotsScreenProps {
  onInspectSnapshot: (selection: SnapshotSelection) => void;
  onSelectScreen?: (screen: ScreenId) => void;
}

const SOURCE_KINDS = [
  { value: 'mssql-bak', label: 'SQL Server backup (.bak)' },
  { value: 'postgres', label: 'PostgreSQL' },
] as const;

const SINK_KINDS = [
  { value: 'clickhouse', label: 'ClickHouse' },
  { value: 'iceberg', label: 'Apache Iceberg' },
] as const;

const PG_SSL_MODES = ['require', 'verify-full', 'verify-ca', 'prefer', 'disable'] as const;

/** Parse optional extra JSON fields from the Advanced JSON disclosure. Secrets never go here. */
function parseAdvancedJson(text: string): { value?: Record<string, unknown>; error?: string } {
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

function secretLabel(secret: SecretRef): string {
  return `${secret.name} (${secret.purpose}, v${secret.version})`;
}

export function ConnectionsSnapshotsScreen({
  onInspectSnapshot,
  onSelectScreen,
}: ConnectionsSnapshotsScreenProps) {
  const { hasPermission } = useSession();
  // Mirrors the server's granular RBAC for POST /connections, POST /sinks, and /keys.
  const canRegister = hasPermission('connections:manage');
  const canReadKeys = hasPermission('keys:read');
  const canManageKeys = hasPermission('keys:manage');

  const connectionsQuery = useConnections();
  const sinksQuery = useSinks();
  const policiesQuery = usePolicies();
  const keysQuery = useKeys(canReadKeys);
  const createConnection = useCreateConnection();
  const createSink = useCreateSink();

  const connections = useMemo(() => connectionsQuery.data ?? [], [connectionsQuery.data]);
  const sinks = sinksQuery.data ?? [];
  const policies = policiesQuery.data ?? [];
  const secrets = keysQuery.data ?? [];

  // Reuse the exact per-connection snapshot query keys used by ConnectionSnapshots so we reflect
  // live discovery progress without duplicate network requests.
  const snapshotQueries = useQueries({
    queries: connections.map((conn) => ({
      queryKey: ['connections', conn.id, 'snapshots'] as const,
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        apiCall('get', '/connections/{id}/snapshots', {
          path: { id: conn.id },
          signal,
        }),
    })),
  });

  const [dismissedOnboarding, setDismissedOnboarding] = useState(false);

  const hasConnections = connections.length > 0;
  const hasSinks = sinks.length > 0;
  const hasSnapshots = snapshotQueries.some((q) => (q.data?.length ?? 0) > 0);
  const hasPolicies = policies.length > 0;
  const snapshotsSettled = snapshotQueries.every((q) => !q.isLoading);
  const isSetupComplete = hasConnections && hasSinks && hasSnapshots && hasPolicies;
  const showOnboarding =
    !dismissedOnboarding &&
    connectionsQuery.isSuccess &&
    sinksQuery.isSuccess &&
    policiesQuery.isSuccess &&
    snapshotsSettled &&
    !isSetupComplete;

  // Source connection form state
  const [showConnForm, setShowConnForm] = useState(false);
  const [connName, setConnName] = useState('');
  const [connKind, setConnKind] = useState<string>(SOURCE_KINDS[0].value);
  const [connBackupUri, setConnBackupUri] = useState('');
  const [connDbFilter, setConnDbFilter] = useState('');
  const [connPgHost, setConnPgHost] = useState('');
  const [connPgPort, setConnPgPort] = useState('5432');
  const [connPgDatabase, setConnPgDatabase] = useState('');
  const [connPgSslMode, setConnPgSslMode] = useState<string>(PG_SSL_MODES[0]);
  const [showConnAdvanced, setShowConnAdvanced] = useState(false);
  const [connAdvancedJson, setConnAdvancedJson] = useState('');
  const [connSecretId, setConnSecretId] = useState('');
  const [connError, setConnError] = useState<string | null>(null);

  // Target sink form state
  const [showSinkForm, setShowSinkForm] = useState(false);
  const [sinkName, setSinkName] = useState('');
  const [sinkKind, setSinkKind] = useState<string>(SINK_KINDS[0].value);
  const [sinkChEndpoint, setSinkChEndpoint] = useState('');
  const [sinkChDatabase, setSinkChDatabase] = useState('');
  const [sinkIcebergUrl, setSinkIcebergUrl] = useState('');
  const [sinkIcebergNamespace, setSinkIcebergNamespace] = useState('');
  const [showSinkAdvanced, setShowSinkAdvanced] = useState(false);
  const [sinkAdvancedJson, setSinkAdvancedJson] = useState('');
  const [sinkSecretId, setSinkSecretId] = useState('');
  const [sinkError, setSinkError] = useState<string | null>(null);

  // Shared inline "+ New Secret" dialog target ('connection' | 'sink' | null)
  const [secretDialogTarget, setSecretDialogTarget] = useState<'connection' | 'sink' | null>(null);

  const resetConnForm = () => {
    setConnName('');
    setConnBackupUri('');
    setConnDbFilter('');
    setConnPgHost('');
    setConnPgPort('5432');
    setConnPgDatabase('');
    setConnPgSslMode(PG_SSL_MODES[0]);
    setShowConnAdvanced(false);
    setConnAdvancedJson('');
    setConnSecretId('');
    setConnError(null);
  };

  const resetSinkForm = () => {
    setSinkName('');
    setSinkChEndpoint('');
    setSinkChDatabase('');
    setSinkIcebergUrl('');
    setSinkIcebergNamespace('');
    setShowSinkAdvanced(false);
    setSinkAdvancedJson('');
    setSinkSecretId('');
    setSinkError(null);
  };

  const handleCreateConnection = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const advanced = parseAdvancedJson(connAdvancedJson);
    if (advanced.error) {
      setConnError(advanced.error);
      return;
    }

    const typedConfig: Record<string, unknown> = {};
    if (connKind === 'mssql-bak') {
      const uri = connBackupUri.trim();
      if (!uri) {
        setConnError('Backup URI is required for SQL Server backup (.bak) sources.');
        return;
      }
      typedConfig.uri = uri;
      if (connDbFilter.trim()) {
        typedConfig.database_filter = connDbFilter.trim();
      }
    } else if (connKind === 'postgres') {
      const host = connPgHost.trim();
      const database = connPgDatabase.trim();
      const port = Number.parseInt(connPgPort.trim(), 10);
      if (!host || !database) {
        setConnError('Host and Database are required for PostgreSQL sources.');
        return;
      }
      if (!Number.isFinite(port) || port < 1 || port > 65535) {
        setConnError('Port must be a valid TCP port between 1 and 65535.');
        return;
      }
      typedConfig.host = host;
      typedConfig.port = port;
      typedConfig.database = database;
      typedConfig.sslmode = connPgSslMode;
    }

    setConnError(null);
    createConnection.mutate(
      {
        name: connName.trim(),
        kind: connKind,
        config: { ...(advanced.value ?? {}), ...typedConfig },
        secret_id: connSecretId.trim() || null,
      },
      {
        onSuccess: () => {
          resetConnForm();
          setShowConnForm(false);
        },
        onError: (err) => setConnError(errorMessage(err)),
      },
    );
  };

  const handleCreateSink = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const advanced = parseAdvancedJson(sinkAdvancedJson);
    if (advanced.error) {
      setSinkError(advanced.error);
      return;
    }

    const typedConfig: Record<string, unknown> = {};
    let objectStoreUrl: string | null = null;

    if (sinkKind === 'clickhouse') {
      const endpoint = sinkChEndpoint.trim();
      const database = sinkChDatabase.trim();
      if (!endpoint || !database) {
        setSinkError('Endpoint and Database are required for ClickHouse sinks.');
        return;
      }
      typedConfig.endpoint = endpoint;
      typedConfig.database = database;
    } else if (sinkKind === 'iceberg') {
      const url = sinkIcebergUrl.trim();
      const namespace = sinkIcebergNamespace.trim();
      if (!url || !namespace) {
        setSinkError('Object Store URL and Namespace are required for Apache Iceberg sinks.');
        return;
      }
      objectStoreUrl = url;
      typedConfig.namespace = namespace;
    }

    setSinkError(null);
    createSink.mutate(
      {
        name: sinkName.trim(),
        kind: sinkKind,
        config: { ...(advanced.value ?? {}), ...typedConfig },
        object_store_url: objectStoreUrl,
        secret_id: sinkSecretId.trim() || null,
      },
      {
        onSuccess: () => {
          resetSinkForm();
          setShowSinkForm(false);
        },
        onError: (err) => setSinkError(errorMessage(err)),
      },
    );
  };

  const onboardingSteps = [
    {
      id: 'source',
      title: '1. Register a source',
      description: 'Connect a backup or PostgreSQL source',
      done: hasConnections,
      action: canRegister
        ? { label: 'Add Source', onClick: () => setShowConnForm(true) }
        : undefined,
    },
    {
      id: 'sink',
      title: '2. Register a target sink',
      description: 'Configure ClickHouse or Apache Iceberg',
      done: hasSinks,
      action: canRegister ? { label: 'Add Sink', onClick: () => setShowSinkForm(true) } : undefined,
    },
    {
      id: 'snapshots',
      title: '3. Discover snapshots',
      description: 'Inspect tables in Catalog Explorer',
      done: hasSnapshots,
      action:
        hasSnapshots && onSelectScreen
          ? { label: 'Open Catalog', onClick: () => onSelectScreen('catalog') }
          : undefined,
    },
    {
      id: 'policy',
      title: '4. Create policy & pipeline',
      description: 'Define rules and run a dry-run plan',
      done: hasPolicies,
      action: onSelectScreen
        ? { label: 'Open Policy Editor', onClick: () => onSelectScreen('policies') }
        : undefined,
    },
  ];
  const activeOnboardingIndex = onboardingSteps.findIndex((step) => !step.done);

  return (
    <div className="space-y-6">
      {!canRegister && (
        <p role="note" className="text-xs text-slate-500">
          Registering sources and sinks requires the Operator or Admin role.
        </p>
      )}
      {showOnboarding && (
        <section
          aria-labelledby="getting-started-heading"
          className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
        >
          <div className="flex items-center justify-between gap-3">
            <h2 id="getting-started-heading" className="text-sm font-semibold text-slate-900">
              Getting Started
            </h2>
            <button
              type="button"
              aria-label="Dismiss Getting Started"
              onClick={() => setDismissedOnboarding(true)}
              className="rounded-md p-1 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <ol className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-4">
            {onboardingSteps.map((step, index) => {
              const isActive = index === activeOnboardingIndex;
              return (
                <li
                  key={step.id}
                  className={
                    step.done
                      ? 'flex flex-col justify-between rounded-lg border border-emerald-200 bg-emerald-50/50 p-3.5'
                      : isActive
                        ? 'flex flex-col justify-between rounded-lg border border-indigo-300 bg-indigo-50/50 p-3.5'
                        : 'flex flex-col justify-between rounded-lg border border-slate-200 bg-slate-50/50 p-3.5'
                  }
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={
                          step.done
                            ? 'text-xs font-semibold text-emerald-900'
                            : isActive
                              ? 'text-xs font-semibold text-indigo-800'
                              : 'text-xs font-semibold text-slate-700'
                        }
                      >
                        {step.title}
                      </span>
                      {step.done ? (
                        <CheckCircle2
                          className="h-4 w-4 shrink-0 text-emerald-600"
                          aria-hidden="true"
                        />
                      ) : isActive ? (
                        <span
                          className="h-2 w-2 shrink-0 rounded-full bg-indigo-600"
                          aria-hidden="true"
                        />
                      ) : null}
                    </div>
                    <p
                      className={
                        isActive ? 'mt-1 text-xs text-slate-600' : 'mt-1 text-xs text-slate-500'
                      }
                    >
                      {step.description}
                    </p>
                  </div>
                  {isActive && step.action && (
                    <div className="mt-2.5">
                      <button
                        type="button"
                        onClick={step.action.onClick}
                        className="inline-flex items-center text-xs font-semibold text-indigo-800 underline underline-offset-2 hover:text-indigo-900"
                      >
                        {step.action.label}
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        </section>
      )}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start">
        <section
          aria-labelledby="connections-heading"
          className="rounded-xl border border-slate-200 bg-white shadow-xs"
        >
          <InlineDisclosure open={showConnForm} onOpenChange={setShowConnForm}>
            {({ open, triggerProps, panelProps, toggle }) => (
              <>
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 sm:px-5 py-3.5 sm:py-4">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Cloud className="h-5 w-5 text-indigo-600 shrink-0" aria-hidden="true" />
                    <div className="min-w-0">
                      <h2
                        id="connections-heading"
                        className="text-base font-semibold text-slate-900"
                      >
                        Source Connections
                      </h2>
                      <p className="text-xs text-slate-500">
                        Backups and databases unbak reads from
                      </p>
                    </div>
                  </div>
                  <button
                    {...triggerProps}
                    type="button"
                    disabled={!canRegister}
                    onClick={toggle}
                    className="inline-flex items-center gap-1.5 rounded-full bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 whitespace-nowrap shrink-0 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    Add Source
                  </button>
                </div>

                {open && (
                  <div {...panelProps}>
                    <form
                      onSubmit={handleCreateConnection}
                      className="border-b border-slate-200 bg-slate-50 px-5 py-4 space-y-3.5"
                      aria-label="Register source connection"
                    >
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label
                            htmlFor="conn-name"
                            className="block text-xs font-medium text-slate-700"
                          >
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
                          <label
                            htmlFor="conn-kind"
                            className="block text-xs font-medium text-slate-700"
                          >
                            Source Kind
                          </label>
                          <Select
                            id="conn-kind"
                            value={connKind}
                            onChange={(e) => {
                              setConnKind(e.target.value);
                              setConnError(null);
                            }}
                            className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
                          >
                            {SOURCE_KINDS.map((k) => (
                              <option key={k.value} value={k.value}>
                                {k.label}
                              </option>
                            ))}
                          </Select>
                        </div>

                        {connKind === 'mssql-bak' ? (
                          <>
                            <div className="sm:col-span-2">
                              <label
                                htmlFor="conn-uri"
                                className="block text-xs font-medium text-slate-700"
                              >
                                Backup URI
                              </label>
                              <TextInput
                                id="conn-uri"
                                type="text"
                                required
                                value={connBackupUri}
                                onChange={(e) => setConnBackupUri(e.target.value)}
                                placeholder="s3://clinical-backups/mssql/full/"
                                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                              />
                            </div>
                            <div className="sm:col-span-2">
                              <label
                                htmlFor="conn-db-filter"
                                className="block text-xs font-medium text-slate-700"
                              >
                                Database Filter (optional)
                              </label>
                              <TextInput
                                id="conn-db-filter"
                                type="text"
                                value={connDbFilter}
                                onChange={(e) => setConnDbFilter(e.target.value)}
                                placeholder="e.g. ClinicalDW"
                                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
                              />
                            </div>
                          </>
                        ) : (
                          <>
                            <div>
                              <label
                                htmlFor="conn-pg-host"
                                className="block text-xs font-medium text-slate-700"
                              >
                                Host
                              </label>
                              <TextInput
                                id="conn-pg-host"
                                type="text"
                                required
                                value={connPgHost}
                                onChange={(e) => setConnPgHost(e.target.value)}
                                placeholder="pg.synthetic.example"
                                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                              />
                            </div>
                            <div>
                              <label
                                htmlFor="conn-pg-port"
                                className="block text-xs font-medium text-slate-700"
                              >
                                Port
                              </label>
                              <TextInput
                                id="conn-pg-port"
                                type="number"
                                min={1}
                                max={65535}
                                required
                                value={connPgPort}
                                onChange={(e) => setConnPgPort(e.target.value)}
                                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                              />
                            </div>
                            <div>
                              <label
                                htmlFor="conn-pg-database"
                                className="block text-xs font-medium text-slate-700"
                              >
                                Database
                              </label>
                              <TextInput
                                id="conn-pg-database"
                                type="text"
                                required
                                value={connPgDatabase}
                                onChange={(e) => setConnPgDatabase(e.target.value)}
                                placeholder="e.g. claims"
                                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                              />
                            </div>
                            <div>
                              <label
                                htmlFor="conn-pg-sslmode"
                                className="block text-xs font-medium text-slate-700"
                              >
                                SSL Mode
                              </label>
                              <Select
                                id="conn-pg-sslmode"
                                value={connPgSslMode}
                                onChange={(e) => setConnPgSslMode(e.target.value)}
                                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                              >
                                {PG_SSL_MODES.map((mode) => (
                                  <option key={mode} value={mode}>
                                    {mode}
                                  </option>
                                ))}
                              </Select>
                            </div>
                          </>
                        )}

                        <div className="sm:col-span-2">
                          <button
                            type="button"
                            aria-expanded={showConnAdvanced}
                            onClick={() => setShowConnAdvanced((prev) => !prev)}
                            className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900"
                          >
                            {showConnAdvanced ? (
                              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                            )}
                            Advanced JSON (optional, no secrets)
                          </button>
                          {showConnAdvanced && (
                            <div className="mt-2">
                              <label htmlFor="conn-advanced-json" className="sr-only">
                                Advanced JSON (optional, no secrets)
                              </label>
                              <TextArea
                                id="conn-advanced-json"
                                rows={3}
                                value={connAdvancedJson}
                                onChange={(e) => setConnAdvancedJson(e.target.value)}
                                placeholder='{"region": "us-east-1"}'
                                className="w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
                              />
                            </div>
                          )}
                        </div>

                        <div className="sm:col-span-2">
                          <label
                            htmlFor="conn-secret-id"
                            className="block text-xs font-medium text-slate-700"
                          >
                            Credential Secret (optional)
                          </label>
                          <div className="mt-1 flex items-center gap-2">
                            {canReadKeys ? (
                              <>
                                <Select
                                  id="conn-secret-id"
                                  value={connSecretId}
                                  onChange={(e) => setConnSecretId(e.target.value)}
                                  className="flex-1 min-w-0 rounded-md px-2.5 py-1.5 text-sm"
                                >
                                  <option value="">Select a secret from Keys...</option>
                                  {secrets.map((sec) => (
                                    <option key={sec.id} value={sec.id}>
                                      {secretLabel(sec)}
                                    </option>
                                  ))}
                                </Select>
                                <OutlinedButton
                                  disabled={!canManageKeys}
                                  onClick={() => setSecretDialogTarget('connection')}
                                  title={
                                    canManageKeys
                                      ? 'Create a new envelope-encrypted secret'
                                      : 'Creating secrets requires keys:manage (Admin role)'
                                  }
                                  className="shrink-0 rounded-md px-3 py-1.5 text-xs font-semibold whitespace-nowrap disabled:cursor-not-allowed"
                                >
                                  + New Secret
                                </OutlinedButton>
                              </>
                            ) : (
                              <TextInput
                                id="conn-secret-id"
                                type="text"
                                value={connSecretId}
                                onChange={(e) => setConnSecretId(e.target.value)}
                                placeholder="Optional secret UUID (from /api/keys or CLI)"
                                className="w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                              />
                            )}
                          </div>
                          <p className="mt-1 text-[11px] text-slate-500">
                            Credentials are envelope-encrypted via{' '}
                            <code className="font-mono">/api/keys</code> or the CLI and never stored
                            in config JSON.
                          </p>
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
                          className="rounded-full bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                        >
                          Save Source Connection
                        </button>
                      </div>
                    </form>
                  </div>
                )}
              </>
            )}
          </InlineDisclosure>

          <div className="divide-y divide-slate-100">
            {connectionsQuery.isLoading && (
              <div className="px-5 py-6 text-sm text-slate-500">Loading connections…</div>
            )}
            {connectionsQuery.error && (
              <div className="p-5">
                <QueryErrorBanner
                  error={connectionsQuery.error}
                  title="Unable to load source connections."
                  onRetry={() => void connectionsQuery.refetch()}
                  isRetrying={connectionsQuery.isFetching}
                />
              </div>
            )}
            {connectionsQuery.isSuccess && connections.length === 0 && (
              <EmptyState
                icon={Cloud}
                title="No source connections yet"
                description="Connect a SQL Server backup or PostgreSQL database using structured fields and secret IDs."
                action={
                  canRegister
                    ? {
                        label: 'Register First Source',
                        onClick: () => setShowConnForm(true),
                        variant: 'primary',
                      }
                    : undefined
                }
              />
            )}
            {connections.map((conn) => (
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
          <InlineDisclosure open={showSinkForm} onOpenChange={setShowSinkForm}>
            {({ open, triggerProps, panelProps, toggle }) => (
              <>
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 sm:px-5 py-3.5 sm:py-4">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Server className="h-5 w-5 text-indigo-600 shrink-0" aria-hidden="true" />
                    <div className="min-w-0">
                      <h2 id="sinks-heading" className="text-base font-semibold text-slate-900">
                        Target Sinks
                      </h2>
                      <p className="text-xs text-slate-500">
                        ClickHouse and Apache Iceberg destinations
                      </p>
                    </div>
                  </div>
                  <button
                    {...triggerProps}
                    type="button"
                    disabled={!canRegister}
                    onClick={toggle}
                    className="inline-flex items-center gap-1.5 rounded-full bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 whitespace-nowrap shrink-0 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    Add Sink
                  </button>
                </div>

                {open && (
                  <div {...panelProps}>
                    <form
                      onSubmit={handleCreateSink}
                      className="border-b border-slate-200 bg-slate-50 px-5 py-4 space-y-3.5"
                      aria-label="Register target sink"
                    >
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label
                            htmlFor="sink-name"
                            className="block text-xs font-medium text-slate-700"
                          >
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
                          <label
                            htmlFor="sink-kind"
                            className="block text-xs font-medium text-slate-700"
                          >
                            Sink Engine
                          </label>
                          <Select
                            id="sink-kind"
                            value={sinkKind}
                            onChange={(e) => {
                              setSinkKind(e.target.value);
                              setSinkError(null);
                            }}
                            className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
                          >
                            {SINK_KINDS.map((k) => (
                              <option key={k.value} value={k.value}>
                                {k.label}
                              </option>
                            ))}
                          </Select>
                        </div>

                        {sinkKind === 'clickhouse' ? (
                          <>
                            <div className="sm:col-span-2">
                              <label
                                htmlFor="sink-ch-endpoint"
                                className="block text-xs font-medium text-slate-700"
                              >
                                Endpoint
                              </label>
                              <TextInput
                                id="sink-ch-endpoint"
                                type="text"
                                required
                                value={sinkChEndpoint}
                                onChange={(e) => setSinkChEndpoint(e.target.value)}
                                placeholder="http://clickhouse.synthetic.example:8123"
                                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                              />
                            </div>
                            <div className="sm:col-span-2">
                              <label
                                htmlFor="sink-ch-database"
                                className="block text-xs font-medium text-slate-700"
                              >
                                Database
                              </label>
                              <TextInput
                                id="sink-ch-database"
                                type="text"
                                required
                                value={sinkChDatabase}
                                onChange={(e) => setSinkChDatabase(e.target.value)}
                                placeholder="e.g. clinical_sandbox"
                                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                              />
                            </div>
                          </>
                        ) : (
                          <>
                            <div className="sm:col-span-2">
                              <label
                                htmlFor="sink-iceberg-url"
                                className="block text-xs font-medium text-slate-700"
                              >
                                Object Store URL
                              </label>
                              <TextInput
                                id="sink-iceberg-url"
                                type="text"
                                required
                                value={sinkIcebergUrl}
                                onChange={(e) => setSinkIcebergUrl(e.target.value)}
                                placeholder="s3://synthetic-warehouse/iceberg/"
                                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                              />
                            </div>
                            <div className="sm:col-span-2">
                              <label
                                htmlFor="sink-iceberg-namespace"
                                className="block text-xs font-medium text-slate-700"
                              >
                                Namespace
                              </label>
                              <TextInput
                                id="sink-iceberg-namespace"
                                type="text"
                                required
                                value={sinkIcebergNamespace}
                                onChange={(e) => setSinkIcebergNamespace(e.target.value)}
                                placeholder="e.g. claims_lake"
                                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                              />
                            </div>
                          </>
                        )}

                        <div className="sm:col-span-2">
                          <button
                            type="button"
                            aria-expanded={showSinkAdvanced}
                            onClick={() => setShowSinkAdvanced((prev) => !prev)}
                            className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900"
                          >
                            {showSinkAdvanced ? (
                              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                            )}
                            Advanced JSON (optional, no secrets)
                          </button>
                          {showSinkAdvanced && (
                            <div className="mt-2">
                              <label htmlFor="sink-advanced-json" className="sr-only">
                                Advanced JSON (optional, no secrets)
                              </label>
                              <TextArea
                                id="sink-advanced-json"
                                rows={2}
                                value={sinkAdvancedJson}
                                onChange={(e) => setSinkAdvancedJson(e.target.value)}
                                placeholder='{"retries": 3}'
                                className="w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
                              />
                            </div>
                          )}
                        </div>

                        <div className="sm:col-span-2">
                          <label
                            htmlFor="sink-secret-id"
                            className="block text-xs font-medium text-slate-700"
                          >
                            Credential Secret (optional)
                          </label>
                          <div className="mt-1 flex items-center gap-2">
                            {canReadKeys ? (
                              <>
                                <Select
                                  id="sink-secret-id"
                                  value={sinkSecretId}
                                  onChange={(e) => setSinkSecretId(e.target.value)}
                                  className="flex-1 min-w-0 rounded-md px-2.5 py-1.5 text-sm"
                                >
                                  <option value="">Select a secret from Keys...</option>
                                  {secrets.map((sec) => (
                                    <option key={sec.id} value={sec.id}>
                                      {secretLabel(sec)}
                                    </option>
                                  ))}
                                </Select>
                                <OutlinedButton
                                  disabled={!canManageKeys}
                                  onClick={() => setSecretDialogTarget('sink')}
                                  title={
                                    canManageKeys
                                      ? 'Create a new envelope-encrypted secret'
                                      : 'Creating secrets requires keys:manage (Admin role)'
                                  }
                                  className="shrink-0 rounded-md px-3 py-1.5 text-xs font-semibold whitespace-nowrap disabled:cursor-not-allowed"
                                >
                                  + New Secret
                                </OutlinedButton>
                              </>
                            ) : (
                              <TextInput
                                id="sink-secret-id"
                                type="text"
                                value={sinkSecretId}
                                onChange={(e) => setSinkSecretId(e.target.value)}
                                placeholder="Optional secret UUID (from /api/keys or CLI)"
                                className="w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                              />
                            )}
                          </div>
                          <p className="mt-1 text-[11px] text-slate-500">
                            Credentials are envelope-encrypted via{' '}
                            <code className="font-mono">/api/keys</code> or the CLI and never stored
                            in config JSON.
                          </p>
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
                          className="rounded-full bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                        >
                          Save Sink
                        </button>
                      </div>
                    </form>
                  </div>
                )}
              </>
            )}
          </InlineDisclosure>

          <div className="divide-y divide-slate-100">
            {sinksQuery.isLoading && (
              <div className="px-5 py-6 text-sm text-slate-500">Loading sinks…</div>
            )}
            {sinksQuery.error && (
              <div className="p-5">
                <QueryErrorBanner
                  error={sinksQuery.error}
                  title="Unable to load target sinks."
                  onRetry={() => void sinksQuery.refetch()}
                  isRetrying={sinksQuery.isFetching}
                />
              </div>
            )}
            {sinksQuery.isSuccess && sinks.length === 0 && (
              <EmptyState
                icon={Server}
                title="No target sinks yet"
                description="Add a ClickHouse or Apache Iceberg destination for transformed outputs."
                action={
                  canRegister
                    ? {
                        label: 'Register Target Sink',
                        onClick: () => setShowSinkForm(true),
                        variant: 'outlined',
                      }
                    : undefined
                }
              />
            )}
            {sinks.map((sink) => (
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
          {connectionsQuery.isSuccess && connections.length === 0 && (
            <EmptyState
              icon={GitBranch}
              title="No snapshots discovered yet"
              description="Snapshots appear here automatically after you register a source connection and run discovery."
            />
          )}
          {connections.map((conn) => (
            <ConnectionSnapshots
              key={conn.id}
              connection={conn}
              canScan={canRegister}
              onInspect={onInspectSnapshot}
            />
          ))}
        </div>
      </section>

      <CreateSecretDialog
        open={secretDialogTarget !== null}
        defaultPurpose="connection_credential"
        title="New Credential Secret"
        onClose={() => setSecretDialogTarget(null)}
        onCreated={(created) => {
          if (secretDialogTarget === 'connection') {
            setConnSecretId(created.id);
          } else if (secretDialogTarget === 'sink') {
            setSinkSecretId(created.id);
          }
          setSecretDialogTarget(null);
        }}
      />
    </div>
  );
}

const WORKER_PENDING_TIMEOUT_MS = 15_000;

function formatRelativeTime(iso: string): string {
  const diffMs = Date.now() - Date.parse(iso);
  if (Number.isNaN(diffMs) || diffMs < 1_000) return 'just now';
  const secs = Math.floor(diffMs / 1_000);
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function DiscoveryStatusStrip({
  job,
  pendingTimedOut,
  canScan,
  isTriggering,
  onRetry,
}: {
  job: DiscoveryJob;
  pendingTimedOut: boolean;
  canScan: boolean;
  isTriggering: boolean;
  onRetry: () => void;
}) {
  if (job.status === 'pending') {
    if (pendingTimedOut) {
      return (
        <div
          role="status"
          className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
        >
          <span className="inline-flex items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden="true" />
            <span>
              No active <code className="font-mono font-semibold">unbak-worker</code> has picked up
              this scan yet. Start <code className="font-mono font-semibold">unbak-worker</code>{' '}
              against this server to run discovery.
            </span>
          </span>
          <span className="text-amber-700 whitespace-nowrap">
            Queued {formatRelativeTime(job.created_at)}
          </span>
        </div>
      );
    }
    return (
      <div
        role="status"
        className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-700"
      >
        <span className="inline-flex items-center gap-2">
          <Loader2
            className="h-3.5 w-3.5 animate-spin text-indigo-600 shrink-0"
            aria-hidden="true"
          />
          <span>Discovery scan queued — waiting for an active unbak-worker…</span>
        </span>
        <span className="text-slate-500 whitespace-nowrap">
          {formatRelativeTime(job.created_at)}
        </span>
      </div>
    );
  }

  if (job.status === 'leased') {
    return (
      <div
        role="status"
        className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-xs text-indigo-900"
      >
        <span className="inline-flex items-center gap-2">
          <Loader2
            className="h-3.5 w-3.5 animate-spin text-indigo-600 shrink-0"
            aria-hidden="true"
          />
          <span>
            Scanning source via{' '}
            <span className="font-mono font-semibold">{job.lease_owner ?? 'worker'}</span>…
          </span>
        </span>
        <span className="text-indigo-700 whitespace-nowrap">
          {formatRelativeTime(job.started_at ?? job.created_at)}
        </span>
      </div>
    );
  }

  if (job.status === 'failed') {
    return (
      <div
        role="alert"
        className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
      >
        <span className="min-w-0 break-words">
          <strong className="font-semibold">Discovery scan failed:</strong>{' '}
          {job.error_detail ?? 'Worker reported an error while scanning this source.'}
        </span>
        {canScan && (
          <OutlinedButton
            tone="danger"
            disabled={isTriggering}
            onClick={onRetry}
            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0 disabled:cursor-not-allowed"
          >
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
            Retry Scan
          </OutlinedButton>
        )}
      </div>
    );
  }

  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50/80 px-3 py-2 text-xs text-emerald-900">
      <span>
        Last scan completed by{' '}
        <span className="font-mono font-medium">{job.lease_owner ?? 'worker'}</span> ·{' '}
        {job.tables_discovered} {job.tables_discovered === 1 ? 'table' : 'tables'} discovered ·{' '}
        {job.suggestions_registered} classification{' '}
        {job.suggestions_registered === 1 ? 'suggestion' : 'suggestions'} ready
      </span>
      <span className="text-emerald-700 whitespace-nowrap">
        {formatRelativeTime(job.finished_at ?? job.created_at)}
      </span>
    </div>
  );
}

function ConnectionSnapshots({
  connection,
  canScan,
  onInspect,
}: {
  connection: Connection;
  canScan: boolean;
  onInspect: (selection: SnapshotSelection) => void;
}) {
  const queryClient = useQueryClient();
  const snapshotsQuery = useSnapshots(connection.id);
  const discoveryJobsQuery = useDiscoveryJobs(connection.id);
  const triggerDiscovery = useTriggerDiscovery(connection.id);

  const snapshots = useMemo(
    () =>
      [...(snapshotsQuery.data ?? [])].sort((a, b) =>
        a.discovered_at.localeCompare(b.discovered_at),
      ),
    [snapshotsQuery.data],
  );
  const latestJob = discoveryJobsQuery.data?.[0];
  const isActiveJob = latestJob?.status === 'pending' || latestJob?.status === 'leased';

  const lastCompletedIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!snapshotsQuery.isSuccess) return;
    if (latestJob?.status === 'completed' && latestJob.id !== lastCompletedIdRef.current) {
      const hadPrevious = lastCompletedIdRef.current !== null;
      lastCompletedIdRef.current = latestJob.id;
      if (hadPrevious || !snapshots.some((s) => s.id === latestJob.snapshot_id)) {
        void queryClient.invalidateQueries({
          queryKey: ['connections', connection.id, 'snapshots'],
        });
        void queryClient.invalidateQueries({
          queryKey: ['snapshots'],
        });
      }
    }
  }, [
    connection.id,
    latestJob?.id,
    latestJob?.snapshot_id,
    latestJob?.status,
    queryClient,
    snapshots,
    snapshotsQuery.isSuccess,
  ]);

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (latestJob?.status !== 'pending') return;
    const createdMs = Date.parse(latestJob.created_at);
    const elapsed = Number.isNaN(createdMs) ? 0 : Date.now() - createdMs;
    const remaining = Math.max(0, WORKER_PENDING_TIMEOUT_MS - elapsed);
    const timer = window.setTimeout(() => {
      setNowMs(Date.now());
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [latestJob?.created_at, latestJob?.id, latestJob?.status]);

  const pendingTimedOut =
    latestJob?.status === 'pending' &&
    !Number.isNaN(Date.parse(latestJob.created_at)) &&
    nowMs - Date.parse(latestJob.created_at) >= WORKER_PENDING_TIMEOUT_MS;

  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <div className="flex items-center gap-2 min-w-0">
          <Database className="h-4 w-4 text-indigo-600 shrink-0" aria-hidden="true" />
          <h3 className="text-sm font-semibold text-slate-900">{connection.name}</h3>
          <span className="text-xs text-slate-500">
            ({snapshots.length} snapshot{snapshots.length === 1 ? '' : 's'})
          </span>
        </div>
        <button
          type="button"
          disabled={!canScan || isActiveJob || triggerDiscovery.isPending}
          onClick={() => triggerDiscovery.mutate()}
          title={!canScan ? 'Scanning sources requires the Operator or Admin role.' : undefined}
          aria-label={`Scan for snapshots on ${connection.name}`}
          className="inline-flex items-center gap-1.5 rounded-full bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 whitespace-nowrap shrink-0 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {(isActiveJob || triggerDiscovery.isPending) && (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          )}
          {isActiveJob || triggerDiscovery.isPending ? 'Scanning…' : 'Scan for Snapshots'}
        </button>
      </div>
      {triggerDiscovery.error && (
        <div role="alert" className="mb-3 text-xs text-rose-700">
          {errorMessage(triggerDiscovery.error)}
        </div>
      )}
      {latestJob && (
        <DiscoveryStatusStrip
          job={latestJob}
          pendingTimedOut={pendingTimedOut}
          canScan={canScan}
          isTriggering={triggerDiscovery.isPending}
          onRetry={() => triggerDiscovery.mutate()}
        />
      )}
      {snapshotsQuery.isLoading && <div className="text-xs text-slate-500">Loading…</div>}
      {snapshotsQuery.error && (
        <QueryErrorBanner
          error={snapshotsQuery.error}
          title="Unable to load snapshots."
          onRetry={() => void snapshotsQuery.refetch()}
          isRetrying={snapshotsQuery.isFetching}
          className="mb-2"
        />
      )}
      {!snapshotsQuery.isLoading && !snapshotsQuery.error && snapshots.length === 0 && (
        <EmptyState
          icon={GitBranch}
          title="No snapshots discovered yet"
          description={
            <>
              Click <strong>Scan for Snapshots</strong> to inspect this source with{' '}
              <code className="font-mono">unbak-worker</code>.
            </>
          }
          compact
          className="rounded-lg border border-dashed border-slate-300 bg-white/70"
        />
      )}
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
    </div>
  );
}
