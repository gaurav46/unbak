import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRight,
  Check,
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
  useDiscoveryJobs,
  useKeys,
  useSinks,
  useSnapshots,
  useTestConnection,
  useTestConnectionById,
  useTestSink,
  useTestSinkById,
  useTriggerDiscovery,
  useUpdateConnection,
  useUpdateSink,
} from '../api/hooks';
import type {
  Connection,
  ConnectionTestResponse,
  DiscoveryJob,
  SecretRef,
  SinkRecord,
} from '../api/types';
import { CreateSecretDialog } from '../components/CreateSecretDialog';
import { DeleteResourceDialog } from '../components/DeleteResourceDialog';
import { OutlinedButton, Select, TextArea, TextInput } from '../components/FormControls';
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
  advancedJson: string;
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
  advancedJson: string;
  extraConfig: Record<string, unknown>;
}

const KNOWN_CONN_KEYS = new Set(['uri', 'endpoint_url', 'region', 'host', 'port', 'database']);
const KNOWN_SINK_KEYS = new Set(['endpoint', 'database', 'namespace', 'catalog_uri']);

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
    advancedJson: '',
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
    advancedJson: Object.keys(extraConfig).length > 0 ? JSON.stringify(extraConfig, null, 2) : '',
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

  const advanced = parseAdvancedJson(form.advancedJson);
  if (advanced.error) {
    return {
      error: advanced.error,
      name,
      kind: form.kind,
      config: {},
      secret_id: secretId,
    };
  }

  const config: Record<string, unknown> = { ...form.extraConfig, ...(advanced.value ?? {}) };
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
    advancedJson: '',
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
    advancedJson: Object.keys(extraConfig).length > 0 ? JSON.stringify(extraConfig, null, 2) : '',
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

  const advanced = parseAdvancedJson(form.advancedJson);
  if (advanced.error) {
    return {
      error: advanced.error,
      name,
      kind: form.kind,
      config: {},
      object_store_url: null,
      secret_id: secretId,
    };
  }

  const config: Record<string, unknown> = { ...form.extraConfig, ...(advanced.value ?? {}) };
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
  // Mirrors the server's granular RBAC for /connections, /sinks, and /keys.
  const canRegister = hasPermission('connections:manage');
  const canReadKeys = hasPermission('keys:read');
  const canManageKeys = hasPermission('keys:manage');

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

  // Shared inline "+ New Secret" dialog target
  const [secretDialogTarget, setSecretDialogTarget] = useState<
    'add-connection' | 'edit-connection' | 'add-sink' | 'edit-sink' | null
  >(null);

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
                        canManageKeys={canManageKeys}
                        keys={keysQuery.data ?? []}
                        onCreateSecret={() => setSecretDialogTarget('add-connection')}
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
                        canManageKeys={canManageKeys}
                        keys={keysQuery.data ?? []}
                        onCreateSecret={() => setSecretDialogTarget('edit-connection')}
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
                        canManageKeys={canManageKeys}
                        keys={keysQuery.data ?? []}
                        onCreateSecret={() => setSecretDialogTarget('add-sink')}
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
                        canManageKeys={canManageKeys}
                        keys={keysQuery.data ?? []}
                        onCreateSecret={() => setSecretDialogTarget('edit-sink')}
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
            <ConnectionSnapshots
              key={conn.id}
              connection={conn}
              canScan={canRegister}
              onInspect={onInspectSnapshot}
            />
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

      <CreateSecretDialog
        open={secretDialogTarget !== null}
        defaultPurpose="connection_credential"
        title="New Credential Secret"
        onClose={() => setSecretDialogTarget(null)}
        onCreated={(created) => {
          if (secretDialogTarget === 'add-connection') {
            setAddConnForm((prev) => ({ ...prev, secretId: created.id }));
          } else if (secretDialogTarget === 'edit-connection') {
            setEditConnForm((prev) => ({ ...prev, secretId: created.id }));
          } else if (secretDialogTarget === 'add-sink') {
            setAddSinkForm((prev) => ({ ...prev, secretId: created.id }));
          } else if (secretDialogTarget === 'edit-sink') {
            setEditSinkForm((prev) => ({ ...prev, secretId: created.id }));
          }
          setSecretDialogTarget(null);
        }}
      />
    </div>
  );
}

function SecretKeyField({
  id,
  value,
  onChange,
  canReadKeys,
  canManageKeys,
  keys,
  onCreateSecret,
}: {
  id: string;
  value: string;
  onChange: (next: string) => void;
  canReadKeys: boolean;
  canManageKeys: boolean;
  keys: readonly SecretRef[];
  onCreateSecret?: () => void;
}) {
  const hasSelectedInList = value === '' || keys.some((k) => k.id === value);

  if (canReadKeys) {
    return (
      <div>
        <label htmlFor={id} className="block text-xs font-medium text-slate-700">
          Secret Key
        </label>
        <div className="mt-1 flex items-center gap-2">
          <Select
            id={id}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            className="flex-1 min-w-0 rounded-md px-2.5 py-1.5 text-sm"
          >
            <option value="">None (ambient credentials)</option>
            {keys.map((k) => (
              <option key={k.id} value={k.id}>
                {k.name} (v{k.version})
              </option>
            ))}
            {!hasSelectedInList && <option value={value}>{value}</option>}
          </Select>
          {onCreateSecret && (
            <OutlinedButton
              disabled={!canManageKeys}
              onClick={onCreateSecret}
              title={
                canManageKeys
                  ? 'Create a new envelope-encrypted secret'
                  : 'Creating secrets requires keys:manage (Admin role)'
              }
              className="shrink-0 rounded-md px-3 py-1.5 text-xs font-semibold whitespace-nowrap disabled:cursor-not-allowed"
            >
              + New Secret
            </OutlinedButton>
          )}
        </div>
        <p className="mt-1 text-[11px] text-slate-500">
          Secrets are envelope-encrypted and never stored in config JSON.
        </p>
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
      <p className="mt-1 text-[11px] text-slate-500">
        Secrets are envelope-encrypted and never stored in config JSON.
      </p>
    </div>
  );
}

function AdvancedJsonDisclosure({
  id,
  value,
  onChange,
  placeholder,
}: {
  id: string;
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900"
      >
        {open ? (
          <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
        )}
        Advanced JSON (optional, no secrets)
      </button>
      {open && (
        <div className="mt-2">
          <label htmlFor={id} className="sr-only">
            Advanced JSON (optional, no secrets)
          </label>
          <TextArea
            id={id}
            rows={2}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            className="w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
          />
        </div>
      )}
    </div>
  );
}

function ConnectionStructuredFields({
  idPrefix,
  value,
  onChange,
  canReadKeys,
  canManageKeys,
  keys,
  onCreateSecret,
}: {
  idPrefix: string;
  value: ConnectionFormState;
  onChange: (next: ConnectionFormState) => void;
  canReadKeys: boolean;
  canManageKeys: boolean;
  keys: readonly SecretRef[];
  onCreateSecret?: () => void;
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

      <AdvancedJsonDisclosure
        id={`${idPrefix}-advanced-json`}
        value={value.advancedJson}
        onChange={(advancedJson) => onChange({ ...value, advancedJson })}
        placeholder='{"sslmode": "require"}'
      />

      <SecretKeyField
        id={`${idPrefix}-secret`}
        value={value.secretId}
        onChange={(secretId) => onChange({ ...value, secretId })}
        canReadKeys={canReadKeys}
        canManageKeys={canManageKeys}
        keys={keys}
        onCreateSecret={onCreateSecret}
      />
    </div>
  );
}

function SinkStructuredFields({
  idPrefix,
  value,
  onChange,
  canReadKeys,
  canManageKeys,
  keys,
  onCreateSecret,
}: {
  idPrefix: string;
  value: SinkFormState;
  onChange: (next: SinkFormState) => void;
  canReadKeys: boolean;
  canManageKeys: boolean;
  keys: readonly SecretRef[];
  onCreateSecret?: () => void;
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

      <AdvancedJsonDisclosure
        id={`${idPrefix}-advanced-json`}
        value={value.advancedJson}
        onChange={(advancedJson) => onChange({ ...value, advancedJson })}
        placeholder='{"retries": 3}'
      />

      <SecretKeyField
        id={`${idPrefix}-secret`}
        value={value.secretId}
        onChange={(secretId) => onChange({ ...value, secretId })}
        canReadKeys={canReadKeys}
        canManageKeys={canManageKeys}
        keys={keys}
        onCreateSecret={onCreateSecret}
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
        <div className="rounded-lg border border-dashed border-slate-300 bg-white/70 px-4 py-3 text-xs text-slate-500">
          No snapshots discovered yet. Click <strong>Scan for Snapshots</strong> to inspect this
          source with <code className="font-mono">unbak-worker</code>.
        </div>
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
