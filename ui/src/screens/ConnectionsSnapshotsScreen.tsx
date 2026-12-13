import { useId, useMemo, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Cloud,
  Database,
  GitBranch,
  HardDrive,
  Layers,
  Loader2,
  Plus,
  Server,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  useConnections,
  useCreateConnection,
  useCreateSink,
  useDeleteConnection,
  useDeleteSink,
  useKeys,
  useSinks,
  useSnapshots,
  useTestConnection,
  useTestConnectionById,
  useTestSink,
  useTestSinkById,
  useUpdateConnection,
  useUpdateSink,
} from '../api/hooks';
import type { Connection, ConnectionTestResponse, SecretRef, SinkRecord } from '../api/types';
import { DeleteResourceDialog } from '../components/DeleteResourceDialog';
import { OutlinedButton, Select, TextInput } from '../components/FormControls';
import { InlineDisclosure } from '../components/InlineDisclosure';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import type { SnapshotSelection } from '../components/SnapshotPicker';
import { useSession } from '../context/SessionContext';
import { formatShortHash } from '../lib/format';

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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STORAGE_SCHEME_RE = /^(s3|gs|az|abfss|file):\/\//;
const HTTP_SCHEME_RE = /^https?:\/\//;

interface ConnectionFormState {
  name: string;
  kind: string;
  uri: string;
  endpointUrl: string;
  region: string;
  host: string;
  port: string;
  database: string;
  secretId: string;
  extraConfig: Record<string, unknown>;
}

interface SinkFormState {
  name: string;
  kind: string;
  endpoint: string;
  database: string;
  objectStoreUrl: string;
  namespace: string;
  catalogUri: string;
  secretId: string;
  extraConfig: Record<string, unknown>;
}

const KNOWN_CONN_KEYS = new Set(['uri', 'endpoint_url', 'region', 'host', 'port', 'database']);
const KNOWN_SINK_KEYS = new Set(['endpoint', 'database', 'namespace', 'catalog_uri']);

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function emptyConnectionForm(kind: string = SOURCE_KINDS[0].value): ConnectionFormState {
  return {
    name: '',
    kind,
    uri: '',
    endpointUrl: '',
    region: '',
    host: '',
    port: '5432',
    database: '',
    secretId: '',
    extraConfig: {},
  };
}

function connectionToForm(conn: Connection): ConnectionFormState {
  const cfg = asRecord(conn.config);
  const extraConfig: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cfg)) {
    if (!KNOWN_CONN_KEYS.has(k)) extraConfig[k] = v;
  }
  return {
    name: conn.name,
    kind: conn.kind,
    uri: asString(cfg.uri),
    endpointUrl: asString(cfg.endpoint_url),
    region: asString(cfg.region),
    host: asString(cfg.host),
    port: typeof cfg.port === 'number' || typeof cfg.port === 'string' ? String(cfg.port) : '5432',
    database: asString(cfg.database),
    secretId: conn.secret_id ?? '',
    extraConfig,
  };
}

function validateAndBuildConnectionPayload(
  form: ConnectionFormState,
  opts: { requireName: boolean; validateUuid: boolean },
): {
  error?: string;
  name: string;
  kind: string;
  config: Record<string, unknown>;
  secret_id: string | null;
} {
  const name = form.name.trim();
  if (opts.requireName && !name) {
    return {
      error: 'Connection Name is required.',
      name,
      kind: form.kind,
      config: {},
      secret_id: null,
    };
  }

  const secretId = form.secretId.trim() || null;
  if (secretId && opts.validateUuid && !UUID_RE.test(secretId)) {
    return {
      error: 'Secret ID must be a valid UUID (e.g. xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).',
      name,
      kind: form.kind,
      config: {},
      secret_id: null,
    };
  }

  const config: Record<string, unknown> = { ...form.extraConfig };
  if (form.kind === 'mssql-bak') {
    const uri = form.uri.trim();
    if (!uri) {
      return {
        error: 'Backup URI is required for SQL Server backup (.bak) sources.',
        name,
        kind: form.kind,
        config: {},
        secret_id: secretId,
      };
    }
    if (!STORAGE_SCHEME_RE.test(uri)) {
      return {
        error: 'Backup URI must start with s3://, gs://, az://, abfss://, or file://.',
        name,
        kind: form.kind,
        config: {},
        secret_id: secretId,
      };
    }
    config.uri = uri;
    if (form.endpointUrl.trim()) config.endpoint_url = form.endpointUrl.trim();
    if (form.region.trim()) config.region = form.region.trim();
  } else if (form.kind === 'postgres') {
    const host = form.host.trim();
    const database = form.database.trim();
    const portText = form.port.trim() || '5432';
    const portNum = Number(portText);
    if (!host) {
      return {
        error: 'Host is required for PostgreSQL sources.',
        name,
        kind: form.kind,
        config: {},
        secret_id: secretId,
      };
    }
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return {
        error: 'Port must be an integer between 1 and 65535.',
        name,
        kind: form.kind,
        config: {},
        secret_id: secretId,
      };
    }
    if (!database) {
      return {
        error: 'Database is required for PostgreSQL sources.',
        name,
        kind: form.kind,
        config: {},
        secret_id: secretId,
      };
    }
    config.host = host;
    config.port = portNum;
    config.database = database;
  }

  return { name, kind: form.kind, config, secret_id: secretId };
}

function emptySinkForm(kind: string = SINK_KINDS[0].value): SinkFormState {
  return {
    name: '',
    kind,
    endpoint: '',
    database: '',
    objectStoreUrl: '',
    namespace: '',
    catalogUri: '',
    secretId: '',
    extraConfig: {},
  };
}

function sinkToForm(sink: SinkRecord): SinkFormState {
  const cfg = asRecord(sink.config);
  const extraConfig: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cfg)) {
    if (!KNOWN_SINK_KEYS.has(k)) extraConfig[k] = v;
  }
  return {
    name: sink.name,
    kind: sink.kind,
    endpoint: asString(cfg.endpoint),
    database: asString(cfg.database),
    objectStoreUrl: sink.object_store_url ?? '',
    namespace: asString(cfg.namespace),
    catalogUri: asString(cfg.catalog_uri),
    secretId: sink.secret_id ?? '',
    extraConfig,
  };
}

function validateAndBuildSinkPayload(
  form: SinkFormState,
  opts: { requireName: boolean; validateUuid: boolean },
): {
  error?: string;
  name: string;
  kind: string;
  config: Record<string, unknown>;
  object_store_url: string | null;
  secret_id: string | null;
} {
  const name = form.name.trim();
  if (opts.requireName && !name) {
    return {
      error: 'Sink Name is required.',
      name,
      kind: form.kind,
      config: {},
      object_store_url: null,
      secret_id: null,
    };
  }

  const secretId = form.secretId.trim() || null;
  if (secretId && opts.validateUuid && !UUID_RE.test(secretId)) {
    return {
      error: 'Secret ID must be a valid UUID (e.g. xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).',
      name,
      kind: form.kind,
      config: {},
      object_store_url: null,
      secret_id: null,
    };
  }

  const config: Record<string, unknown> = { ...form.extraConfig };
  let objectStoreUrl: string | null = null;

  if (form.kind === 'clickhouse') {
    const endpoint = form.endpoint.trim();
    const database = form.database.trim();
    if (!endpoint) {
      return {
        error: 'Endpoint URL is required for ClickHouse sinks.',
        name,
        kind: form.kind,
        config: {},
        object_store_url: null,
        secret_id: secretId,
      };
    }
    if (!HTTP_SCHEME_RE.test(endpoint)) {
      return {
        error: 'ClickHouse Endpoint URL must start with http:// or https://.',
        name,
        kind: form.kind,
        config: {},
        object_store_url: null,
        secret_id: secretId,
      };
    }
    if (!database) {
      return {
        error: 'Database is required for ClickHouse sinks.',
        name,
        kind: form.kind,
        config: {},
        object_store_url: null,
        secret_id: secretId,
      };
    }
    config.endpoint = endpoint;
    config.database = database;
  } else if (form.kind === 'iceberg') {
    const url = form.objectStoreUrl.trim();
    const namespace = form.namespace.trim();
    if (!url) {
      return {
        error: 'Object Store URL is required for Apache Iceberg sinks.',
        name,
        kind: form.kind,
        config: {},
        object_store_url: null,
        secret_id: secretId,
      };
    }
    if (!STORAGE_SCHEME_RE.test(url)) {
      return {
        error: 'Object Store URL must use s3://, gs://, az://, abfss://, or file://.',
        name,
        kind: form.kind,
        config: {},
        object_store_url: null,
        secret_id: secretId,
      };
    }
    if (!namespace) {
      return {
        error: 'Namespace is required for Apache Iceberg sinks.',
        name,
        kind: form.kind,
        config: {},
        object_store_url: null,
        secret_id: secretId,
      };
    }
    objectStoreUrl = url;
    config.namespace = namespace;
    if (form.catalogUri.trim()) config.catalog_uri = form.catalogUri.trim();
  }

  return {
    name,
    kind: form.kind,
    config,
    object_store_url: objectStoreUrl,
    secret_id: secretId,
  };
}

function configSummary(config: unknown): string {
  if (config === null || typeof config !== 'object') return '—';
  const entries = Object.entries(config as Record<string, unknown>);
  if (entries.length === 0) return '—';
  return entries
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' · ');
}

function formatSecretLabel(secretId: string, keysById: Map<string, SecretRef>): string {
  const key = keysById.get(secretId);
  return key ? `${key.name} (v${key.version})` : secretId;
}

export function ConnectionsSnapshotsScreen({ onInspectSnapshot }: ConnectionsSnapshotsScreenProps) {
  const { hasPermission } = useSession();
  const canRegister = hasPermission('connections:manage');
  const canReadKeys = hasPermission('keys:read');

  const connectionsQuery = useConnections();
  const sinksQuery = useSinks();
  const keysQuery = useKeys(canReadKeys);

  const createConnection = useCreateConnection();
  const updateConnection = useUpdateConnection();
  const deleteConnection = useDeleteConnection();
  const testConnection = useTestConnection();
  const testConnectionById = useTestConnectionById();

  const createSink = useCreateSink();
  const updateSink = useUpdateSink();
  const deleteSink = useDeleteSink();
  const testSink = useTestSink();
  const testSinkById = useTestSinkById();

  const keysById = useMemo(() => {
    const map = new Map<string, SecretRef>();
    for (const key of keysQuery.data ?? []) {
      map.set(key.id, key);
    }
    return map;
  }, [keysQuery.data]);

  // Add Source Connection form state
  const [showConnForm, setShowConnForm] = useState(false);
  const [addConnForm, setAddConnForm] = useState<ConnectionFormState>(() => emptyConnectionForm());
  const [addConnError, setAddConnError] = useState<string | null>(null);
  const [addConnProbe, setAddConnProbe] = useState<ConnectionTestResponse | null>(null);

  // Inline Edit Connection state
  const [editingConnId, setEditingConnId] = useState<string | null>(null);
  const [editConnForm, setEditConnForm] = useState<ConnectionFormState>(() =>
    emptyConnectionForm(),
  );
  const [editConnError, setEditConnError] = useState<string | null>(null);
  const [editConnProbe, setEditConnProbe] = useState<ConnectionTestResponse | null>(null);

  // Row-level probe results for connections
  const [connRowProbes, setConnRowProbes] = useState<Record<string, ConnectionTestResponse>>({});
  const [connRowProbeErrors, setConnRowProbeErrors] = useState<Record<string, string>>({});
  const [probingConnId, setProbingConnId] = useState<string | null>(null);

  // Add Target Sink form state
  const [showSinkForm, setShowSinkForm] = useState(false);
  const [addSinkForm, setAddSinkForm] = useState<SinkFormState>(() => emptySinkForm());
  const [addSinkError, setAddSinkError] = useState<string | null>(null);
  const [addSinkProbe, setAddSinkProbe] = useState<ConnectionTestResponse | null>(null);

  // Inline Edit Sink state
  const [editingSinkId, setEditingSinkId] = useState<string | null>(null);
  const [editSinkForm, setEditSinkForm] = useState<SinkFormState>(() => emptySinkForm());
  const [editSinkError, setEditSinkError] = useState<string | null>(null);
  const [editSinkProbe, setEditSinkProbe] = useState<ConnectionTestResponse | null>(null);

  // Row-level probe results for sinks
  const [sinkRowProbes, setSinkRowProbes] = useState<Record<string, ConnectionTestResponse>>({});
  const [sinkRowProbeErrors, setSinkRowProbeErrors] = useState<Record<string, string>>({});
  const [probingSinkId, setProbingSinkId] = useState<string | null>(null);

  // Delete confirmation dialog state
  const [deleteTarget, setDeleteTarget] = useState<
    | { kind: 'connection'; id: string; name: string }
    | { kind: 'sink'; id: string; name: string }
    | null
  >(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const handleCreateConnection = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const built = validateAndBuildConnectionPayload(addConnForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setAddConnError(built.error);
      return;
    }
    setAddConnError(null);
    createConnection.mutate(
      {
        name: built.name,
        kind: built.kind,
        config: built.config,
        secret_id: built.secret_id,
      },
      {
        onSuccess: () => {
          setAddConnForm(emptyConnectionForm());
          setAddConnProbe(null);
          setShowConnForm(false);
        },
        onError: (err) => setAddConnError(errorMessage(err)),
      },
    );
  };

  const handleTestAddConnection = () => {
    const built = validateAndBuildConnectionPayload(addConnForm, {
      requireName: false,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setAddConnError(built.error);
      return;
    }
    setAddConnError(null);
    testConnection.mutate(
      {
        kind: built.kind,
        config: built.config,
        secret_id: built.secret_id,
      },
      {
        onSuccess: (res) => setAddConnProbe(res),
        onError: (err) => setAddConnError(errorMessage(err)),
      },
    );
  };

  const handleOpenEditConnection = (conn: Connection) => {
    if (editingConnId === conn.id) {
      setEditingConnId(null);
      setEditConnError(null);
      setEditConnProbe(null);
      return;
    }
    setEditingConnId(conn.id);
    setEditConnForm(connectionToForm(conn));
    setEditConnError(null);
    setEditConnProbe(null);
  };

  const handleTestEditConnection = () => {
    const built = validateAndBuildConnectionPayload(editConnForm, {
      requireName: false,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setEditConnError(built.error);
      return;
    }
    setEditConnError(null);
    testConnection.mutate(
      {
        kind: built.kind,
        config: built.config,
        secret_id: built.secret_id,
      },
      {
        onSuccess: (res) => setEditConnProbe(res),
        onError: (err) => setEditConnError(errorMessage(err)),
      },
    );
  };

  const handleTestAndSaveConnection = async (event: FormEvent<HTMLFormElement>, connId: string) => {
    event.preventDefault();
    const built = validateAndBuildConnectionPayload(editConnForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setEditConnError(built.error);
      return;
    }
    setEditConnError(null);
    try {
      const probe = await testConnection.mutateAsync({
        kind: built.kind,
        config: built.config,
        secret_id: built.secret_id,
      });
      setEditConnProbe(probe);
      if (!probe.ok) {
        return;
      }
      await updateConnection.mutateAsync({
        id: connId,
        body: {
          name: built.name,
          kind: built.kind,
          config: built.config,
          secret_id: built.secret_id,
        },
      });
      setEditingConnId(null);
      setEditConnProbe(null);
    } catch (err) {
      setEditConnError(errorMessage(err));
    }
  };

  const handleTestConnectionRow = (connId: string) => {
    setProbingConnId(connId);
    setConnRowProbeErrors((prev) => {
      const next = { ...prev };
      delete next[connId];
      return next;
    });
    testConnectionById.mutate(connId, {
      onSuccess: (res) => {
        setConnRowProbes((prev) => ({ ...prev, [connId]: res }));
      },
      onError: (err) => {
        setConnRowProbeErrors((prev) => ({ ...prev, [connId]: errorMessage(err) }));
      },
      onSettled: () => {
        setProbingConnId((cur) => (cur === connId ? null : cur));
      },
    });
  };

  const handleCreateSink = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const built = validateAndBuildSinkPayload(addSinkForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setAddSinkError(built.error);
      return;
    }
    setAddSinkError(null);
    createSink.mutate(
      {
        name: built.name,
        kind: built.kind,
        config: built.config,
        object_store_url: built.object_store_url,
        secret_id: built.secret_id,
      },
      {
        onSuccess: () => {
          setAddSinkForm(emptySinkForm());
          setAddSinkProbe(null);
          setShowSinkForm(false);
        },
        onError: (err) => setAddSinkError(errorMessage(err)),
      },
    );
  };

  const handleTestAddSink = () => {
    const built = validateAndBuildSinkPayload(addSinkForm, {
      requireName: false,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setAddSinkError(built.error);
      return;
    }
    setAddSinkError(null);
    testSink.mutate(
      {
        kind: built.kind,
        config: built.config,
        object_store_url: built.object_store_url,
        secret_id: built.secret_id,
      },
      {
        onSuccess: (res) => setAddSinkProbe(res),
        onError: (err) => setAddSinkError(errorMessage(err)),
      },
    );
  };

  const handleOpenEditSink = (sink: SinkRecord) => {
    if (editingSinkId === sink.id) {
      setEditingSinkId(null);
      setEditSinkError(null);
      setEditSinkProbe(null);
      return;
    }
    setEditingSinkId(sink.id);
    setEditSinkForm(sinkToForm(sink));
    setEditSinkError(null);
    setEditSinkProbe(null);
  };

  const handleTestEditSink = () => {
    const built = validateAndBuildSinkPayload(editSinkForm, {
      requireName: false,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setEditSinkError(built.error);
      return;
    }
    setEditSinkError(null);
    testSink.mutate(
      {
        kind: built.kind,
        config: built.config,
        object_store_url: built.object_store_url,
        secret_id: built.secret_id,
      },
      {
        onSuccess: (res) => setEditSinkProbe(res),
        onError: (err) => setEditSinkError(errorMessage(err)),
      },
    );
  };

  const handleTestAndSaveSink = async (event: FormEvent<HTMLFormElement>, sinkId: string) => {
    event.preventDefault();
    const built = validateAndBuildSinkPayload(editSinkForm, {
      requireName: true,
      validateUuid: !canReadKeys,
    });
    if (built.error) {
      setEditSinkError(built.error);
      return;
    }
    setEditSinkError(null);
    try {
      const probe = await testSink.mutateAsync({
        kind: built.kind,
        config: built.config,
        object_store_url: built.object_store_url,
        secret_id: built.secret_id,
      });
      setEditSinkProbe(probe);
      if (!probe.ok) {
        return;
      }
      await updateSink.mutateAsync({
        id: sinkId,
        body: {
          name: built.name,
          kind: built.kind,
          config: built.config,
          object_store_url: built.object_store_url,
          secret_id: built.secret_id,
        },
      });
      setEditingSinkId(null);
      setEditSinkProbe(null);
    } catch (err) {
      setEditSinkError(errorMessage(err));
    }
  };

  const handleTestSinkRow = (sinkId: string) => {
    setProbingSinkId(sinkId);
    setSinkRowProbeErrors((prev) => {
      const next = { ...prev };
      delete next[sinkId];
      return next;
    });
    testSinkById.mutate(sinkId, {
      onSuccess: (res) => {
        setSinkRowProbes((prev) => ({ ...prev, [sinkId]: res }));
      },
      onError: (err) => {
        setSinkRowProbeErrors((prev) => ({ ...prev, [sinkId]: errorMessage(err) }));
      },
      onSettled: () => {
        setProbingSinkId((cur) => (cur === sinkId ? null : cur));
      },
    });
  };

  const handleConfirmDelete = () => {
    if (!deleteTarget) return;
    setDeleteError(null);
    if (deleteTarget.kind === 'connection') {
      deleteConnection.mutate(deleteTarget.id, {
        onSuccess: () => {
          if (editingConnId === deleteTarget.id) setEditingConnId(null);
          setDeleteTarget(null);
        },
        onError: (err) => setDeleteError(errorMessage(err)),
      });
    } else {
      deleteSink.mutate(deleteTarget.id, {
        onSuccess: () => {
          if (editingSinkId === deleteTarget.id) setEditingSinkId(null);
          setDeleteTarget(null);
        },
        onError: (err) => setDeleteError(errorMessage(err)),
      });
    }
  };

  const isDeleting = deleteConnection.isPending || deleteSink.isPending;

  return (
    <div className="space-y-6">
      {!canRegister && (
        <p role="note" className="text-xs text-slate-500">
          Managing sources and sinks requires the Operator or Admin role.
        </p>
      )}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start">
        {/* Source Connections Card */}
        <section
          aria-labelledby="connections-heading"
          className="rounded-xl border border-slate-200 bg-white shadow-xs"
        >
          <InlineDisclosure
            open={showConnForm}
            onOpenChange={(next) => {
              setShowConnForm(next);
              if (!next) {
                setAddConnError(null);
                setAddConnProbe(null);
              }
            }}
          >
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
                      noValidate
                      className="border-b border-slate-200 bg-slate-50 px-5 py-4 space-y-3.5"
                      aria-label="Register source connection"
                    >
                      <ConnectionStructuredFields
                        idPrefix="add-conn"
                        value={addConnForm}
                        onChange={(next) => {
                          setAddConnForm(next);
                          setAddConnError(null);
                        }}
                        canReadKeys={canReadKeys}
                        keys={keysQuery.data ?? []}
                      />
                      {addConnError && (
                        <div role="alert" className="text-xs text-rose-700">
                          {addConnError}
                        </div>
                      )}
                      {addConnProbe && <TestResultBox result={addConnProbe} />}
                      <div className="flex flex-wrap justify-end gap-2">
                        <OutlinedButton
                          onClick={() => setShowConnForm(false)}
                          className="rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                        >
                          Cancel
                        </OutlinedButton>
                        <OutlinedButton
                          onClick={handleTestAddConnection}
                          disabled={testConnection.isPending || createConnection.isPending}
                          className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                        >
                          {testConnection.isPending && (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          )}
                          Test Connection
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
            {(connectionsQuery.data ?? []).map((conn) => {
              const isEditing = editingConnId === conn.id;
              const isProbingRow = probingConnId === conn.id;
              const rowProbe = connRowProbes[conn.id];
              const rowProbeError = connRowProbeErrors[conn.id];

              return (
                <div key={conn.id} className="px-5 py-3.5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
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
                          Secret:{' '}
                          <span className="font-mono">
                            {formatSecretLabel(conn.secret_id, keysById)}
                          </span>
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <OutlinedButton
                        disabled={!canRegister || isProbingRow}
                        onClick={() => handleTestConnectionRow(conn.id)}
                        aria-label={`Test ${conn.name}`}
                        className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium"
                      >
                        {isProbingRow && (
                          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                        )}
                        Test
                      </OutlinedButton>
                      <OutlinedButton
                        disabled={!canRegister}
                        onClick={() => handleOpenEditConnection(conn)}
                        aria-label={`Edit ${conn.name}`}
                        aria-expanded={isEditing}
                        className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                          isEditing ? 'border-indigo-600 bg-indigo-50 text-indigo-700' : ''
                        }`}
                      >
                        Edit
                      </OutlinedButton>
                      <OutlinedButton
                        tone="danger"
                        disabled={!canRegister}
                        onClick={() => {
                          setDeleteError(null);
                          setDeleteTarget({ kind: 'connection', id: conn.id, name: conn.name });
                        }}
                        aria-label={`Delete ${conn.name}`}
                        className="inline-flex items-center justify-center rounded-md p-1.5"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </OutlinedButton>
                    </div>
                  </div>

                  {rowProbeError && (
                    <div role="alert" className="mt-2.5 text-xs text-rose-700">
                      {rowProbeError}
                    </div>
                  )}

                  {rowProbe && !isEditing && (
                    <div className="mt-3">
                      <TestResultBox
                        result={rowProbe}
                        onDismiss={() =>
                          setConnRowProbes((prev) => {
                            const next = { ...prev };
                            delete next[conn.id];
                            return next;
                          })
                        }
                      />
                    </div>
                  )}

                  {isEditing && (
                    <form
                      onSubmit={(e) => void handleTestAndSaveConnection(e, conn.id)}
                      noValidate
                      aria-label={`Edit source connection ${conn.name}`}
                      className="mt-3.5 rounded-lg border border-slate-200 bg-slate-50/80 p-4 space-y-3.5"
                    >
                      <ConnectionStructuredFields
                        idPrefix={`edit-conn-${conn.id}`}
                        value={editConnForm}
                        onChange={(next) => {
                          setEditConnForm(next);
                          setEditConnError(null);
                        }}
                        canReadKeys={canReadKeys}
                        keys={keysQuery.data ?? []}
                      />
                      {editConnError && (
                        <div role="alert" className="text-xs text-rose-700">
                          {editConnError}
                        </div>
                      )}
                      {editConnProbe && <TestResultBox result={editConnProbe} />}
                      <div className="flex flex-wrap justify-end gap-2 pt-1">
                        <OutlinedButton
                          onClick={() => {
                            setEditingConnId(null);
                            setEditConnError(null);
                            setEditConnProbe(null);
                          }}
                          disabled={testConnection.isPending || updateConnection.isPending}
                          className="rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                        >
                          Cancel
                        </OutlinedButton>
                        <OutlinedButton
                          onClick={handleTestEditConnection}
                          disabled={testConnection.isPending || updateConnection.isPending}
                          className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                        >
                          {testConnection.isPending && (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          )}
                          Test Connection
                        </OutlinedButton>
                        <button
                          type="submit"
                          disabled={testConnection.isPending || updateConnection.isPending}
                          className="inline-flex items-center gap-1.5 rounded-full bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                        >
                          {updateConnection.isPending && (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          )}
                          Test and Save
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        {/* Target Sinks Card */}
        <section
          aria-labelledby="sinks-heading"
          className="rounded-xl border border-slate-200 bg-white shadow-xs"
        >
          <InlineDisclosure
            open={showSinkForm}
            onOpenChange={(next) => {
              setShowSinkForm(next);
              if (!next) {
                setAddSinkError(null);
                setAddSinkProbe(null);
              }
            }}
          >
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
                      noValidate
                      className="border-b border-slate-200 bg-slate-50 px-5 py-4 space-y-3.5"
                      aria-label="Register target sink"
                    >
                      <SinkStructuredFields
                        idPrefix="add-sink"
                        value={addSinkForm}
                        onChange={(next) => {
                          setAddSinkForm(next);
                          setAddSinkError(null);
                        }}
                        canReadKeys={canReadKeys}
                        keys={keysQuery.data ?? []}
                      />
                      {addSinkError && (
                        <div role="alert" className="text-xs text-rose-700">
                          {addSinkError}
                        </div>
                      )}
                      {addSinkProbe && <TestResultBox result={addSinkProbe} />}
                      <div className="flex flex-wrap justify-end gap-2">
                        <OutlinedButton
                          onClick={() => setShowSinkForm(false)}
                          className="rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                        >
                          Cancel
                        </OutlinedButton>
                        <OutlinedButton
                          onClick={handleTestAddSink}
                          disabled={testSink.isPending || createSink.isPending}
                          className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                        >
                          {testSink.isPending && (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          )}
                          Test Sink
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
            {(sinksQuery.data ?? []).map((sink) => {
              const isEditing = editingSinkId === sink.id;
              const isProbingRow = probingSinkId === sink.id;
              const rowProbe = sinkRowProbes[sink.id];
              const rowProbeError = sinkRowProbeErrors[sink.id];

              return (
                <div key={sink.id} className="px-5 py-3.5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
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
                          Secret:{' '}
                          <span className="font-mono">
                            {formatSecretLabel(sink.secret_id, keysById)}
                          </span>
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <OutlinedButton
                        disabled={!canRegister || isProbingRow}
                        onClick={() => handleTestSinkRow(sink.id)}
                        aria-label={`Test ${sink.name}`}
                        className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium"
                      >
                        {isProbingRow && (
                          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                        )}
                        Test
                      </OutlinedButton>
                      <OutlinedButton
                        disabled={!canRegister}
                        onClick={() => handleOpenEditSink(sink)}
                        aria-label={`Edit ${sink.name}`}
                        aria-expanded={isEditing}
                        className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                          isEditing ? 'border-indigo-600 bg-indigo-50 text-indigo-700' : ''
                        }`}
                      >
                        Edit
                      </OutlinedButton>
                      <OutlinedButton
                        tone="danger"
                        disabled={!canRegister}
                        onClick={() => {
                          setDeleteError(null);
                          setDeleteTarget({ kind: 'sink', id: sink.id, name: sink.name });
                        }}
                        aria-label={`Delete ${sink.name}`}
                        className="inline-flex items-center justify-center rounded-md p-1.5"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </OutlinedButton>
                    </div>
                  </div>

                  {rowProbeError && (
                    <div role="alert" className="mt-2.5 text-xs text-rose-700">
                      {rowProbeError}
                    </div>
                  )}

                  {rowProbe && !isEditing && (
                    <div className="mt-3">
                      <TestResultBox
                        result={rowProbe}
                        onDismiss={() =>
                          setSinkRowProbes((prev) => {
                            const next = { ...prev };
                            delete next[sink.id];
                            return next;
                          })
                        }
                      />
                    </div>
                  )}

                  {isEditing && (
                    <form
                      onSubmit={(e) => void handleTestAndSaveSink(e, sink.id)}
                      noValidate
                      aria-label={`Edit target sink ${sink.name}`}
                      className="mt-3.5 rounded-lg border border-slate-200 bg-slate-50/80 p-4 space-y-3.5"
                    >
                      <SinkStructuredFields
                        idPrefix={`edit-sink-${sink.id}`}
                        value={editSinkForm}
                        onChange={(next) => {
                          setEditSinkForm(next);
                          setEditSinkError(null);
                        }}
                        canReadKeys={canReadKeys}
                        keys={keysQuery.data ?? []}
                      />
                      {editSinkError && (
                        <div role="alert" className="text-xs text-rose-700">
                          {editSinkError}
                        </div>
                      )}
                      {editSinkProbe && <TestResultBox result={editSinkProbe} />}
                      <div className="flex flex-wrap justify-end gap-2 pt-1">
                        <OutlinedButton
                          onClick={() => {
                            setEditingSinkId(null);
                            setEditSinkError(null);
                            setEditSinkProbe(null);
                          }}
                          disabled={testSink.isPending || updateSink.isPending}
                          className="rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                        >
                          Cancel
                        </OutlinedButton>
                        <OutlinedButton
                          onClick={handleTestEditSink}
                          disabled={testSink.isPending || updateSink.isPending}
                          className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                        >
                          {testSink.isPending && (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          )}
                          Test Sink
                        </OutlinedButton>
                        <button
                          type="submit"
                          disabled={testSink.isPending || updateSink.isPending}
                          className="inline-flex items-center gap-1.5 rounded-full bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                        >
                          {updateSink.isPending && (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          )}
                          Test and Save
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      </div>

      {/* Discovered Snapshots */}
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
            <ConnectionSnapshots key={conn.id} connection={conn} onInspect={onInspectSnapshot} />
          ))}
        </div>
      </section>

      <DeleteResourceDialog
        key={deleteTarget ? `${deleteTarget.kind}:${deleteTarget.id}` : 'closed'}
        open={deleteTarget !== null}
        resourceLabel={deleteTarget?.kind === 'sink' ? 'target sink' : 'source connection'}
        resourceName={deleteTarget?.name ?? ''}
        deleting={isDeleting}
        error={deleteError}
        onCancel={() => {
          setDeleteTarget(null);
          setDeleteError(null);
        }}
        onConfirm={handleConfirmDelete}
      />
    </div>
  );
}

function SecretKeyField({
  id,
  value,
  onChange,
  canReadKeys,
  keys,
}: {
  id: string;
  value: string;
  onChange: (next: string) => void;
  canReadKeys: boolean;
  keys: readonly SecretRef[];
}) {
  const hasSelectedInList = value === '' || keys.some((k) => k.id === value);

  if (canReadKeys) {
    return (
      <div>
        <label htmlFor={id} className="block text-xs font-medium text-slate-700">
          Secret Key
        </label>
        <Select
          id={id}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
        >
          <option value="">None (ambient credentials)</option>
          {keys.map((k) => (
            <option key={k.id} value={k.id}>
              {k.name} (v{k.version})
            </option>
          ))}
          {!hasSelectedInList && <option value={value}>{value}</option>}
        </Select>
      </div>
    );
  }

  return (
    <div>
      <label htmlFor={id} className="block text-xs font-medium text-slate-700">
        Secret ID (optional UUID)
      </label>
      <TextInput
        id={id}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="e.g. 00000000-0000-4000-8013-000000000001"
        className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
      />
    </div>
  );
}

function ConnectionStructuredFields({
  idPrefix,
  value,
  onChange,
  canReadKeys,
  keys,
}: {
  idPrefix: string;
  value: ConnectionFormState;
  onChange: (next: ConnectionFormState) => void;
  canReadKeys: boolean;
  keys: readonly SecretRef[];
}) {
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label htmlFor={`${idPrefix}-name`} className="block text-xs font-medium text-slate-700">
            Connection Name
          </label>
          <TextInput
            id={`${idPrefix}-name`}
            type="text"
            required
            value={value.name}
            onChange={(e) => onChange({ ...value, name: e.target.value })}
            placeholder="e.g. clinical-gcs-archive"
            className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
          />
        </div>
        <div>
          <label htmlFor={`${idPrefix}-kind`} className="block text-xs font-medium text-slate-700">
            Source Kind
          </label>
          <Select
            id={`${idPrefix}-kind`}
            value={value.kind}
            onChange={(e) => onChange({ ...value, kind: e.target.value })}
            className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
          >
            {SOURCE_KINDS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </Select>
        </div>
      </div>

      {value.kind === 'mssql-bak' ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="sm:col-span-2">
            <label htmlFor={`${idPrefix}-uri`} className="block text-xs font-medium text-slate-700">
              Backup URI
            </label>
            <TextInput
              id={`${idPrefix}-uri`}
              type="text"
              required
              value={value.uri}
              onChange={(e) => onChange({ ...value, uri: e.target.value })}
              placeholder="s3://synthetic-backups/mssql/clinical/"
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
            />
          </div>
          <div>
            <label
              htmlFor={`${idPrefix}-endpoint-url`}
              className="block text-xs font-medium text-slate-700"
            >
              Endpoint URL (optional)
            </label>
            <TextInput
              id={`${idPrefix}-endpoint-url`}
              type="text"
              value={value.endpointUrl}
              onChange={(e) => onChange({ ...value, endpointUrl: e.target.value })}
              placeholder="https://s3.synthetic.example"
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
            />
          </div>
          <div>
            <label
              htmlFor={`${idPrefix}-region`}
              className="block text-xs font-medium text-slate-700"
            >
              Region (optional)
            </label>
            <TextInput
              id={`${idPrefix}-region`}
              type="text"
              value={value.region}
              onChange={(e) => onChange({ ...value, region: e.target.value })}
              placeholder="us-east-1"
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
            />
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label
              htmlFor={`${idPrefix}-host`}
              className="block text-xs font-medium text-slate-700"
            >
              Host
            </label>
            <TextInput
              id={`${idPrefix}-host`}
              type="text"
              required
              value={value.host}
              onChange={(e) => onChange({ ...value, host: e.target.value })}
              placeholder="pg.synthetic.example"
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
            />
          </div>
          <div>
            <label
              htmlFor={`${idPrefix}-port`}
              className="block text-xs font-medium text-slate-700"
            >
              Port
            </label>
            <TextInput
              id={`${idPrefix}-port`}
              type="text"
              inputMode="numeric"
              value={value.port}
              onChange={(e) => onChange({ ...value, port: e.target.value })}
              placeholder="5432"
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
            />
          </div>
          <div>
            <label
              htmlFor={`${idPrefix}-database`}
              className="block text-xs font-medium text-slate-700"
            >
              Database
            </label>
            <TextInput
              id={`${idPrefix}-database`}
              type="text"
              required
              value={value.database}
              onChange={(e) => onChange({ ...value, database: e.target.value })}
              placeholder="claims"
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
            />
          </div>
        </div>
      )}

      <SecretKeyField
        id={`${idPrefix}-secret`}
        value={value.secretId}
        onChange={(secretId) => onChange({ ...value, secretId })}
        canReadKeys={canReadKeys}
        keys={keys}
      />
    </div>
  );
}

function SinkStructuredFields({
  idPrefix,
  value,
  onChange,
  canReadKeys,
  keys,
}: {
  idPrefix: string;
  value: SinkFormState;
  onChange: (next: SinkFormState) => void;
  canReadKeys: boolean;
  keys: readonly SecretRef[];
}) {
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label htmlFor={`${idPrefix}-name`} className="block text-xs font-medium text-slate-700">
            Sink Name
          </label>
          <TextInput
            id={`${idPrefix}-name`}
            type="text"
            required
            value={value.name}
            onChange={(e) => onChange({ ...value, name: e.target.value })}
            placeholder="e.g. iceberg-sandbox"
            className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
          />
        </div>
        <div>
          <label htmlFor={`${idPrefix}-kind`} className="block text-xs font-medium text-slate-700">
            Sink Engine
          </label>
          <Select
            id={`${idPrefix}-kind`}
            value={value.kind}
            onChange={(e) => onChange({ ...value, kind: e.target.value })}
            className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
          >
            {SINK_KINDS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </Select>
        </div>
      </div>

      {value.kind === 'clickhouse' ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label
              htmlFor={`${idPrefix}-endpoint`}
              className="block text-xs font-medium text-slate-700"
            >
              Endpoint URL
            </label>
            <TextInput
              id={`${idPrefix}-endpoint`}
              type="text"
              required
              value={value.endpoint}
              onChange={(e) => onChange({ ...value, endpoint: e.target.value })}
              placeholder="http://clickhouse.synthetic.example:8123"
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
            />
          </div>
          <div>
            <label
              htmlFor={`${idPrefix}-database`}
              className="block text-xs font-medium text-slate-700"
            >
              Database
            </label>
            <TextInput
              id={`${idPrefix}-database`}
              type="text"
              required
              value={value.database}
              onChange={(e) => onChange({ ...value, database: e.target.value })}
              placeholder="clinical_sandbox"
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
            />
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="sm:col-span-2">
            <label
              htmlFor={`${idPrefix}-object-store-url`}
              className="block text-xs font-medium text-slate-700"
            >
              Object Store URL
            </label>
            <TextInput
              id={`${idPrefix}-object-store-url`}
              type="text"
              required
              value={value.objectStoreUrl}
              onChange={(e) => onChange({ ...value, objectStoreUrl: e.target.value })}
              placeholder="s3://synthetic-warehouse/iceberg/"
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
            />
          </div>
          <div>
            <label
              htmlFor={`${idPrefix}-namespace`}
              className="block text-xs font-medium text-slate-700"
            >
              Namespace
            </label>
            <TextInput
              id={`${idPrefix}-namespace`}
              type="text"
              required
              value={value.namespace}
              onChange={(e) => onChange({ ...value, namespace: e.target.value })}
              placeholder="claims_lake"
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
            />
          </div>
          <div>
            <label
              htmlFor={`${idPrefix}-catalog-uri`}
              className="block text-xs font-medium text-slate-700"
            >
              Catalog URI (optional)
            </label>
            <TextInput
              id={`${idPrefix}-catalog-uri`}
              type="text"
              value={value.catalogUri}
              onChange={(e) => onChange({ ...value, catalogUri: e.target.value })}
              placeholder="https://catalog.synthetic.example"
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
            />
          </div>
        </div>
      )}

      <SecretKeyField
        id={`${idPrefix}-secret`}
        value={value.secretId}
        onChange={(secretId) => onChange({ ...value, secretId })}
        canReadKeys={canReadKeys}
        keys={keys}
      />
    </div>
  );
}

function TestResultBox({
  result,
  onDismiss,
}: {
  result: ConnectionTestResponse;
  onDismiss?: () => void;
}) {
  const headingId = useId();
  return (
    <div
      role={result.ok ? 'status' : 'alert'}
      aria-labelledby={headingId}
      className="rounded-lg border border-slate-200 bg-white p-3.5 space-y-2"
    >
      <div className="flex items-center justify-between gap-2">
        <span id={headingId} className="sr-only">
          {result.ok ? 'Connection test passed' : 'Connection test failed'}
        </span>
        <span className="text-[11px] font-medium text-slate-500">
          {result.ok ? 'Probe passed' : 'Probe failed'} · {result.total_latency_ms} ms
        </span>
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss test result"
            className="rounded p-0.5 text-slate-500 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
      <ul className="space-y-2">
        {result.steps.map((step, idx) => (
          <li key={`${step.name}-${idx}`} className="flex items-start gap-2 text-xs">
            {step.status === 'pass' && (
              <Check className="h-4 w-4 shrink-0 text-emerald-700 mt-0.5" aria-hidden="true" />
            )}
            {step.status === 'warning' && (
              <AlertTriangle
                className="h-4 w-4 shrink-0 text-amber-700 mt-0.5"
                aria-hidden="true"
              />
            )}
            {step.status === 'fatal' && (
              <XCircle className="h-4 w-4 shrink-0 text-rose-700 mt-0.5" aria-hidden="true" />
            )}
            <div className="min-w-0">
              <div
                className={
                  step.status === 'warning'
                    ? 'text-amber-900'
                    : step.status === 'fatal'
                      ? 'text-rose-800'
                      : 'text-slate-700'
                }
              >
                <strong className="font-semibold">{step.name}</strong> — {step.message}
              </div>
              {step.hint && <div className="mt-0.5 text-[11px] text-slate-600">{step.hint}</div>}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ConnectionSnapshots({
  connection,
  onInspect,
}: {
  connection: Connection;
  onInspect: (selection: SnapshotSelection) => void;
}) {
  const snapshotsQuery = useSnapshots(connection.id);
  const snapshots = [...(snapshotsQuery.data ?? [])].sort((a, b) =>
    a.discovered_at.localeCompare(b.discovered_at),
  );

  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4">
      <div className="flex items-center gap-2 mb-3">
        <Database className="h-4 w-4 text-indigo-600 shrink-0" aria-hidden="true" />
        <h3 className="text-sm font-semibold text-slate-900">{connection.name}</h3>
        <span className="text-xs text-slate-500">
          ({snapshots.length} snapshot{snapshots.length === 1 ? '' : 's'})
        </span>
      </div>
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
