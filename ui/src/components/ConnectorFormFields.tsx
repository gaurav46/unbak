import { useId, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  Minus,
  X,
  XCircle,
} from 'lucide-react';
import type {
  Connection,
  ConnectionTestResponse,
  ProbeJob,
  ProbeStepResult,
  SecretRef,
  SinkRecord,
} from '../api/types';
import { useProbeJob } from '../api/hooks';
import { OutlinedButton, Select, TextArea, TextInput } from './FormControls';

const SOURCE_KINDS = [
  { value: 'mssql-bak', label: 'SQL Server backup (.bak)' },
  { value: 'postgres', label: 'PostgreSQL' },
] as const;

const SINK_KINDS = [
  { value: 'clickhouse', label: 'ClickHouse' },
  { value: 'iceberg', label: 'Apache Iceberg' },
] as const;

const PG_SSL_MODES = ['require', 'verify-full', 'verify-ca', 'prefer', 'disable'] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STORAGE_SCHEME_RE = /^(s3|s3a|gs|gcs|az|abfs|abfss|file):\/\//i;
const HTTP_SCHEME_RE = /^https?:\/\//;

function hasParentDirTraversal(input: string): boolean {
  if (input.includes('\\')) return true;
  if (/(^|\/)\.\.(\/|$)/.test(input)) return true;
  try {
    const decoded = decodeURIComponent(input);
    return decoded.includes('\\') || /(^|\/)\.\.(\/|$)/.test(decoded);
  } catch {
    return true;
  }
}

export interface ConnectionFormState {
  name: string;
  kind: string;
  uri: string;
  databaseFilter: string;
  endpointUrl: string;
  region: string;
  host: string;
  port: string;
  database: string;
  sslMode: string;
  secretId: string;
  advancedJson: string;
  extraConfig: Record<string, unknown>;
}

export interface SinkFormState {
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

const KNOWN_CONN_KEYS = new Set([
  'uri',
  'database_filter',
  'endpoint_url',
  'region',
  'host',
  'port',
  'database',
  'sslmode',
]);
const KNOWN_SINK_KEYS = new Set(['endpoint', 'database', 'namespace', 'catalog_uri']);

/** Parse optional extra JSON fields from the Advanced JSON disclosure. Secrets never go here. */
function parseAdvancedJson(text: string): {
  value?: Record<string, unknown>;
  error?: string;
} {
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

export function emptyConnectionForm(kind: string = SOURCE_KINDS[0].value): ConnectionFormState {
  return {
    name: '',
    kind,
    uri: '',
    databaseFilter: '',
    endpointUrl: '',
    region: '',
    host: '',
    port: '5432',
    database: '',
    sslMode: PG_SSL_MODES[0],
    secretId: '',
    advancedJson: '',
    extraConfig: {},
  };
}

export function connectionToForm(conn: Connection): ConnectionFormState {
  const cfg = asRecord(conn.config);
  const extraConfig: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cfg)) {
    if (!KNOWN_CONN_KEYS.has(k)) extraConfig[k] = v;
  }
  return {
    name: conn.name,
    kind: conn.kind,
    uri: asString(cfg.uri),
    databaseFilter: asString(cfg.database_filter),
    endpointUrl: asString(cfg.endpoint_url),
    region: asString(cfg.region),
    host: asString(cfg.host),
    port: typeof cfg.port === 'number' || typeof cfg.port === 'string' ? String(cfg.port) : '5432',
    database: asString(cfg.database),
    sslMode: asString(cfg.sslmode) || PG_SSL_MODES[0],
    secretId: conn.secret_id ?? '',
    advancedJson: Object.keys(extraConfig).length > 0 ? JSON.stringify(extraConfig, null, 2) : '',
    extraConfig,
  };
}

export function validateAndBuildConnectionPayload(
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
    const hasScheme = uri.includes('://') || /^file:/i.test(uri);
    if (hasScheme && !STORAGE_SCHEME_RE.test(uri)) {
      return {
        error:
          'Backup URI must start with s3://, gs://, az://, abfss://, or file://, or be a relative local .bak path.',
        name,
        kind: form.kind,
        config: {},
        secret_id: secretId,
      };
    }
    if (hasParentDirTraversal(uri)) {
      return {
        error: 'Backup URI must not contain ".." parent-directory traversal or backslashes.',
        name,
        kind: form.kind,
        config: {},
        secret_id: secretId,
      };
    }
    config.uri = uri;
    if (form.databaseFilter.trim()) config.database_filter = form.databaseFilter.trim();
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
    config.sslmode = form.sslMode || PG_SSL_MODES[0];
  }

  return { name, kind: form.kind, config, secret_id: secretId };
}

export function emptySinkForm(kind: string = SINK_KINDS[0].value): SinkFormState {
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

export function sinkToForm(sink: SinkRecord): SinkFormState {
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

export function validateAndBuildSinkPayload(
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
          Credentials are envelope-encrypted via <code className="font-mono">/api/keys</code> or the
          CLI and never stored in config JSON.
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
        Credentials are envelope-encrypted via <code className="font-mono">/api/keys</code> or the
        CLI and never stored in config JSON.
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

export function ConnectionStructuredFields({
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
            placeholder="e.g. local-clinical-bak"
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
              placeholder="sample.bak or file:///var/lib/unbak/backups/sample.bak"
              aria-describedby={`${idPrefix}-uri-help`}
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
            />
            <p id={`${idPrefix}-uri-help`} className="mt-1 text-[11px] text-slate-500">
              Enter a relative path (e.g. sample.bak) or a file:/// URI inside the configured backup
              directory. Cloud URIs and PostgreSQL discovery are not yet enabled on workers.
            </p>
          </div>
          <div className="sm:col-span-2">
            <label
              htmlFor={`${idPrefix}-database-filter`}
              className="block text-xs font-medium text-slate-700"
            >
              Database Filter (optional)
            </label>
            <TextInput
              id={`${idPrefix}-database-filter`}
              type="text"
              value={value.databaseFilter}
              onChange={(e) => onChange({ ...value, databaseFilter: e.target.value })}
              placeholder="e.g. ClaimsDB"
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
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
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
          <div>
            <label
              htmlFor={`${idPrefix}-sslmode`}
              className="block text-xs font-medium text-slate-700"
            >
              SSL Mode
            </label>
            <Select
              id={`${idPrefix}-sslmode`}
              value={value.sslMode}
              onChange={(e) => onChange({ ...value, sslMode: e.target.value })}
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
            >
              {PG_SSL_MODES.map((mode) => (
                <option key={mode} value={mode}>
                  {mode}
                </option>
              ))}
            </Select>
          </div>
          <p className="sm:col-span-2 text-[11px] text-slate-500">
            Note: unbak-worker currently discovers local .bak files only. PostgreSQL sources can be
            registered and tested, but live PostgreSQL snapshot discovery is not yet enabled on
            workers.
          </p>
        </div>
      )}

      <AdvancedJsonDisclosure
        id={`${idPrefix}-advanced-json`}
        value={value.advancedJson}
        onChange={(advancedJson) => onChange({ ...value, advancedJson })}
        placeholder='{"connect_timeout_secs": 15}'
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

export function SinkStructuredFields({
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

interface DisplayProbeStep {
  name: string;
  status: ProbeStepResult['status'] | 'running';
  message: string;
  hint?: string | null;
  latency_ms?: number | null;
}

const WORKER_STAGE2_NAMES = new Set([
  'Read Access',
  'Write Access',
  'Target Database',
  'Warehouse Write Access',
  'Data-Plane Access',
]);

function isProbeStillInFlight(result: ConnectionTestResponse): boolean {
  if (!result.job_id) return false;
  if (result.ok && result.status === 'pass') return false;
  if (result.status === 'fatal') return false;
  if (!result.worker_id) return true;
  return result.steps.some(
    (step) => step.name === 'Worker verification' && step.status === 'warning',
  );
}

function deriveOverallStatus(steps: readonly ProbeStepResult[]): ProbeStepResult['status'] {
  if (steps.length === 0) return 'warning';
  let status: ProbeStepResult['status'] = 'pass';
  for (const step of steps) {
    if (step.status === 'fatal') return 'fatal';
    if (step.status === 'warning' || step.status === 'skipped') {
      status = 'warning';
    }
  }
  return status;
}

function resolveProbeDisplay(
  initial: ConnectionTestResponse,
  probeJob: ProbeJob | undefined,
): {
  effective: ConnectionTestResponse;
  displaySteps: DisplayProbeStep[];
  isRunningOnWorker: boolean;
  isQueuedForWorker: boolean;
  activeWorkerId: string | null;
} {
  if (probeJob?.status === 'completed') {
    if (probeJob.result) {
      return {
        effective: probeJob.result,
        displaySteps: probeJob.result.steps,
        isRunningOnWorker: false,
        isQueuedForWorker: false,
        activeWorkerId: probeJob.result.worker_id ?? probeJob.lease_owner ?? null,
      };
    }
    const status = deriveOverallStatus(probeJob.steps);
    const synthesized: ConnectionTestResponse = {
      ok: status === 'pass',
      status,
      total_latency_ms: initial.total_latency_ms,
      steps: probeJob.steps,
      job_id: probeJob.id,
      worker_id: probeJob.lease_owner ?? initial.worker_id ?? null,
    };
    return {
      effective: synthesized,
      displaySteps: synthesized.steps,
      isRunningOnWorker: false,
      isQueuedForWorker: false,
      activeWorkerId: synthesized.worker_id ?? null,
    };
  }

  if (probeJob?.status === 'failed') {
    if (probeJob.result) {
      return {
        effective: probeJob.result,
        displaySteps: probeJob.result.steps,
        isRunningOnWorker: false,
        isQueuedForWorker: false,
        activeWorkerId: probeJob.result.worker_id ?? probeJob.lease_owner ?? null,
      };
    }
    const steps: ProbeStepResult[] = [...probeJob.steps];
    if (!steps.some((step) => step.status === 'fatal')) {
      steps.push({
        name: 'Worker verification',
        status: 'fatal',
        message: probeJob.error_detail ?? 'Worker verification failed.',
        hint: null,
        latency_ms: null,
      });
    }
    const synthesized: ConnectionTestResponse = {
      ok: false,
      status: 'fatal',
      total_latency_ms: initial.total_latency_ms,
      steps,
      job_id: probeJob.id,
      worker_id: probeJob.lease_owner ?? initial.worker_id ?? null,
    };
    return {
      effective: synthesized,
      displaySteps: synthesized.steps,
      isRunningOnWorker: false,
      isQueuedForWorker: false,
      activeWorkerId: synthesized.worker_id ?? null,
    };
  }

  const inFlight = isProbeStillInFlight(initial);
  const activeWorkerId = probeJob?.lease_owner ?? initial.worker_id ?? null;
  const isRunningOnWorker =
    probeJob?.status === 'leased' || (inFlight && Boolean(activeWorkerId) && !probeJob);

  if (isRunningOnWorker) {
    const baseSteps: ProbeStepResult[] =
      probeJob && probeJob.steps.length > 0
        ? probeJob.steps
        : initial.steps.filter(
            (step) => step.name !== 'Worker verification' && step.status !== 'skipped',
          );
    const displaySteps: DisplayProbeStep[] = [...baseSteps];
    const hasTls = baseSteps.some((step) => step.name === 'TLS & Credentials');
    if (!hasTls) {
      displaySteps.push({
        name: 'TLS & Credentials',
        status: 'running',
        message: activeWorkerId
          ? `Worker ${activeWorkerId} is verifying TLS handshake and credentials...`
          : 'Worker is verifying TLS handshake and credentials...',
      });
    }
    const hasStage2 = baseSteps.some((step) => WORKER_STAGE2_NAMES.has(step.name));
    if (!hasStage2) {
      const stage2Name =
        probeJob?.target_kind === 'sink' ||
        initial.steps.some((step) => step.name === 'Write Access')
          ? 'Write Access'
          : 'Read Access';
      if (hasTls) {
        displaySteps.push({
          name: stage2Name,
          status: 'running',
          message: activeWorkerId
            ? `Worker ${activeWorkerId} is verifying ${stage2Name}...`
            : `Worker is verifying ${stage2Name}...`,
        });
      } else {
        displaySteps.push({
          name: stage2Name,
          status: 'skipped',
          message: 'Waiting for TLS & Credentials',
        });
      }
    }
    return {
      effective: {
        ...initial,
        ok: false,
        status: 'warning',
        worker_id: activeWorkerId,
      },
      displaySteps,
      isRunningOnWorker: true,
      isQueuedForWorker: false,
      activeWorkerId,
    };
  }

  return {
    effective: initial,
    displaySteps: initial.steps,
    isRunningOnWorker: false,
    isQueuedForWorker: inFlight && !activeWorkerId,
    activeWorkerId,
  };
}

export function TestResultBox({
  result,
  onDismiss,
  onRetry,
  retrying = false,
  onSaveWithoutLiveVerification,
  savingWithoutLiveVerification = false,
}: {
  result: ConnectionTestResponse;
  onDismiss?: () => void;
  onRetry?: () => void;
  retrying?: boolean;
  onSaveWithoutLiveVerification?: () => void;
  savingWithoutLiveVerification?: boolean;
}) {
  const headingId = useId();
  const pollJobId = !retrying && isProbeStillInFlight(result) ? (result.job_id ?? null) : null;
  const probeJobQuery = useProbeJob(pollJobId);
  const { effective, displaySteps, isRunningOnWorker, isQueuedForWorker, activeWorkerId } =
    resolveProbeDisplay(result, probeJobQuery.data);

  const isVerifiedPass = effective.ok && effective.status === 'pass';
  const isPartial = !isVerifiedPass && effective.status === 'warning';

  const statusLabel = isVerifiedPass
    ? 'Verification passed'
    : isRunningOnWorker
      ? 'Partial check · Running on worker'
      : isPartial
        ? 'Partial check'
        : 'Verification failed';

  const pillClass = isVerifiedPass
    ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
    : isPartial
      ? 'border-amber-200 bg-amber-50 text-amber-800'
      : 'border-rose-200 bg-rose-50 text-rose-700';

  return (
    <div
      role={isVerifiedPass ? 'status' : 'alert'}
      aria-labelledby={headingId}
      className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span
            id={headingId}
            className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-semibold ${pillClass}`}
          >
            {isRunningOnWorker && (
              <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden="true" />
            )}
            {statusLabel}
          </span>
          {activeWorkerId ? (
            <span className="inline-flex items-center gap-1.5 rounded bg-slate-100 px-2 py-0.5 font-mono text-[11px] font-medium text-slate-700">
              {isRunningOnWorker && (
                <Loader2 className="h-3 w-3 animate-spin text-indigo-600" aria-hidden="true" />
              )}
              {activeWorkerId}
            </span>
          ) : isQueuedForWorker || effective.job_id ? (
            <span className="rounded bg-amber-50 px-2 py-0.5 font-mono text-[11px] font-medium text-amber-800">
              Queued for worker
            </span>
          ) : null}
          <span className="font-mono text-[11px] text-slate-500">
            {effective.total_latency_ms} ms
          </span>
        </div>
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss test result"
            className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>

      <ul className="space-y-2.5 px-3.5 py-3">
        {displaySteps.map((step, idx) => (
          <li
            key={`${step.name}-${idx}`}
            className="flex items-start justify-between gap-3 text-xs"
          >
            <div className="flex items-start gap-2.5 min-w-0">
              {step.status === 'pass' && (
                <Check className="h-4 w-4 shrink-0 text-emerald-700 mt-0.5" aria-hidden="true" />
              )}
              {step.status === 'warning' && (
                <AlertTriangle
                  className="h-4 w-4 shrink-0 text-amber-600 mt-0.5"
                  aria-hidden="true"
                />
              )}
              {step.status === 'fatal' && (
                <XCircle className="h-4 w-4 shrink-0 text-rose-600 mt-0.5" aria-hidden="true" />
              )}
              {step.status === 'running' && (
                <Loader2
                  className="h-4 w-4 shrink-0 animate-spin text-indigo-600 mt-0.5"
                  aria-hidden="true"
                />
              )}
              {step.status === 'skipped' && (
                <Minus className="h-4 w-4 shrink-0 text-slate-400 mt-0.5" aria-hidden="true" />
              )}
              <div className="min-w-0">
                <div
                  className={
                    step.status === 'warning'
                      ? 'text-amber-900'
                      : step.status === 'fatal'
                        ? 'text-rose-800'
                        : step.status === 'skipped'
                          ? 'text-slate-500'
                          : 'text-slate-700'
                  }
                >
                  <strong className="font-semibold text-slate-900">{step.name}</strong> —{' '}
                  {step.message}
                </div>
                {step.hint && <div className="mt-0.5 text-[11px] text-slate-500">{step.hint}</div>}
              </div>
            </div>
            {step.latency_ms != null && step.status !== 'skipped' && step.status !== 'running' && (
              <span
                className={`shrink-0 font-mono text-[11px] ${
                  step.status === 'fatal' ? 'text-rose-600' : 'text-slate-400'
                }`}
              >
                {step.latency_ms} ms
              </span>
            )}
          </li>
        ))}
      </ul>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 bg-slate-50/70 px-3.5 py-2">
        <span className="text-[11px] text-slate-500">
          Credentials unwrapped on worker only (ADR 0008)
        </span>
        <div className="flex flex-wrap items-center gap-2">
          {isPartial && onSaveWithoutLiveVerification && (
            <OutlinedButton
              onClick={onSaveWithoutLiveVerification}
              disabled={retrying || savingWithoutLiveVerification}
              className="rounded-md px-2.5 py-1 text-xs font-medium"
            >
              {savingWithoutLiveVerification ? 'Saving…' : 'Save without live verification'}
            </OutlinedButton>
          )}
          {onRetry && (
            <OutlinedButton
              onClick={onRetry}
              disabled={retrying}
              className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-semibold text-slate-800"
            >
              {retrying && <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />}
              Retry on Worker
            </OutlinedButton>
          )}
        </div>
      </div>
    </div>
  );
}
