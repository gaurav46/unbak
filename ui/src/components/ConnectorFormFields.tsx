import { useEffect, useId, useRef, useState, type RefObject } from 'react';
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
import type { Connection, ConnectionTestResponse, SecretRef, SinkRecord } from '../api/types';
import { FieldError, FormField, OutlinedButton, Select, TextArea, TextInput } from './FormControls';
import { restoreFocusOrFallback } from './LiveStatusRegion';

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
  };
}

export function connectionToForm(conn: Connection): ConnectionFormState {
  const cfg = asRecord(conn.config);
  const customConfig: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cfg)) {
    if (!KNOWN_CONN_KEYS.has(k)) customConfig[k] = v;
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
    advancedJson: Object.keys(customConfig).length > 0 ? JSON.stringify(customConfig, null, 2) : '',
  };
}

export type ConnectionFieldKey =
  'name' | 'uri' | 'host' | 'port' | 'database' | 'advancedJson' | 'secretId';

export type ConnectionFieldErrors = Partial<Record<ConnectionFieldKey, string>>;

export const CONNECTION_FIELD_ID_SUFFIX: Record<ConnectionFieldKey, string> = {
  name: 'name',
  uri: 'uri',
  host: 'host',
  port: 'port',
  database: 'database',
  advancedJson: 'advanced-json',
  secretId: 'secret',
};

export function validateAndBuildConnectionPayload(
  form: ConnectionFormState,
  opts: { requireName: boolean; validateUuid: boolean },
): {
  error?: string;
  fieldErrors?: ConnectionFieldErrors;
  firstInvalidField?: ConnectionFieldKey;
  name: string;
  kind: string;
  config: Record<string, unknown>;
  secret_id: string | null;
} {
  const fieldErrors: ConnectionFieldErrors = {};
  let firstInvalidField: ConnectionFieldKey | undefined;
  const recordError = (field: ConnectionFieldKey, message: string) => {
    if (!fieldErrors[field]) {
      fieldErrors[field] = message;
      if (!firstInvalidField) firstInvalidField = field;
    }
  };

  const name = form.name.trim();
  if (opts.requireName && !name) {
    recordError('name', 'Connection Name is required.');
  }

  const secretId = form.secretId.trim() || null;
  if (secretId && opts.validateUuid && !UUID_RE.test(secretId)) {
    recordError(
      'secretId',
      'Secret ID must be a valid UUID (e.g. xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).',
    );
  }

  const advanced = parseAdvancedJson(form.advancedJson);
  if (advanced.error) {
    recordError('advancedJson', advanced.error);
  }

  const config: Record<string, unknown> = { ...(advanced.value ?? {}) };
  if (form.kind === 'mssql-bak') {
    const uri = form.uri.trim();
    if (!uri) {
      recordError('uri', 'Backup URI is required for SQL Server backup (.bak) sources.');
    } else {
      const hasScheme = uri.includes('://') || /^file:/i.test(uri);
      if (hasScheme && !STORAGE_SCHEME_RE.test(uri)) {
        recordError(
          'uri',
          'Backup URI must start with s3://, gs://, az://, abfss://, or file://, or be a relative local .bak path.',
        );
      } else if (hasParentDirTraversal(uri)) {
        recordError(
          'uri',
          'Backup URI must not contain ".." parent-directory traversal or backslashes.',
        );
      } else {
        config.uri = uri;
      }
    }
    if (form.databaseFilter.trim()) config.database_filter = form.databaseFilter.trim();
    if (form.endpointUrl.trim()) config.endpoint_url = form.endpointUrl.trim();
    if (form.region.trim()) config.region = form.region.trim();
  } else if (form.kind === 'postgres') {
    const host = form.host.trim();
    const database = form.database.trim();
    const portText = form.port.trim() || '5432';
    const portNum = Number(portText);
    if (!host) {
      recordError('host', 'Host is required for PostgreSQL sources.');
    }
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      recordError('port', 'Port must be an integer between 1 and 65535.');
    }
    if (!database) {
      recordError('database', 'Database is required for PostgreSQL sources.');
    }
    if (!fieldErrors.host && !fieldErrors.port && !fieldErrors.database) {
      config.host = host;
      config.port = portNum;
      config.database = database;
      config.sslmode = form.sslMode || PG_SSL_MODES[0];
    }
  }

  if (firstInvalidField) {
    return {
      error: fieldErrors[firstInvalidField],
      fieldErrors,
      firstInvalidField,
      name,
      kind: form.kind,
      config: {},
      secret_id: fieldErrors.secretId ? null : secretId,
    };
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
  };
}

export function sinkToForm(sink: SinkRecord): SinkFormState {
  const cfg = asRecord(sink.config);
  const customConfig: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cfg)) {
    if (!KNOWN_SINK_KEYS.has(k)) customConfig[k] = v;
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
    advancedJson: Object.keys(customConfig).length > 0 ? JSON.stringify(customConfig, null, 2) : '',
  };
}

export type SinkFieldKey =
  'name' | 'endpoint' | 'database' | 'objectStoreUrl' | 'namespace' | 'advancedJson' | 'secretId';

export type SinkFieldErrors = Partial<Record<SinkFieldKey, string>>;

export const SINK_FIELD_ID_SUFFIX: Record<SinkFieldKey, string> = {
  name: 'name',
  endpoint: 'endpoint',
  database: 'database',
  objectStoreUrl: 'object-store-url',
  namespace: 'namespace',
  advancedJson: 'advanced-json',
  secretId: 'secret',
};

export function validateAndBuildSinkPayload(
  form: SinkFormState,
  opts: { requireName: boolean; validateUuid: boolean },
): {
  error?: string;
  fieldErrors?: SinkFieldErrors;
  firstInvalidField?: SinkFieldKey;
  name: string;
  kind: string;
  config: Record<string, unknown>;
  object_store_url: string | null;
  secret_id: string | null;
} {
  const fieldErrors: SinkFieldErrors = {};
  let firstInvalidField: SinkFieldKey | undefined;
  const recordError = (field: SinkFieldKey, message: string) => {
    if (!fieldErrors[field]) {
      fieldErrors[field] = message;
      if (!firstInvalidField) firstInvalidField = field;
    }
  };

  const name = form.name.trim();
  if (opts.requireName && !name) {
    recordError('name', 'Sink Name is required.');
  }

  const secretId = form.secretId.trim() || null;
  if (secretId && opts.validateUuid && !UUID_RE.test(secretId)) {
    recordError(
      'secretId',
      'Secret ID must be a valid UUID (e.g. xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).',
    );
  }

  const advanced = parseAdvancedJson(form.advancedJson);
  if (advanced.error) {
    recordError('advancedJson', advanced.error);
  }

  const config: Record<string, unknown> = { ...(advanced.value ?? {}) };
  let objectStoreUrl: string | null = null;

  if (form.kind === 'clickhouse') {
    const endpoint = form.endpoint.trim();
    const database = form.database.trim();
    if (!endpoint) {
      recordError('endpoint', 'Endpoint URL is required for ClickHouse sinks.');
    } else if (!HTTP_SCHEME_RE.test(endpoint)) {
      recordError('endpoint', 'ClickHouse Endpoint URL must start with http:// or https://.');
    }
    if (!database) {
      recordError('database', 'Database is required for ClickHouse sinks.');
    }
    if (!fieldErrors.endpoint && !fieldErrors.database) {
      config.endpoint = endpoint;
      config.database = database;
    }
  } else if (form.kind === 'iceberg') {
    const url = form.objectStoreUrl.trim();
    const namespace = form.namespace.trim();
    if (!url) {
      recordError('objectStoreUrl', 'Object Store URL is required for Apache Iceberg sinks.');
    } else if (!STORAGE_SCHEME_RE.test(url)) {
      recordError(
        'objectStoreUrl',
        'Object Store URL must use s3://, gs://, az://, abfss://, or file://.',
      );
    }
    if (!namespace) {
      recordError('namespace', 'Namespace is required for Apache Iceberg sinks.');
    }
    if (!fieldErrors.objectStoreUrl && !fieldErrors.namespace) {
      objectStoreUrl = url;
      config.namespace = namespace;
      if (form.catalogUri.trim()) config.catalog_uri = form.catalogUri.trim();
    }
  }

  if (firstInvalidField) {
    return {
      error: fieldErrors[firstInvalidField],
      fieldErrors,
      firstInvalidField,
      name,
      kind: form.kind,
      config: {},
      object_store_url: null,
      secret_id: fieldErrors.secretId ? null : secretId,
    };
  }

  return {
    name,
    kind: form.kind,
    config,
    object_store_url: objectStoreUrl,
    secret_id: secretId,
  };
}

function isAllowedConnectorSecretPurpose(purpose: string): boolean {
  return purpose === 'connection_credential';
}

function SecretKeyField({
  id,
  value,
  onChange,
  error,
  canReadKeys,
  canManageKeys,
  keys,
  onCreateSecret,
}: {
  id: string;
  value: string;
  onChange: (next: string) => void;
  error?: string;
  canReadKeys: boolean;
  canManageKeys: boolean;
  keys: readonly SecretRef[];
  onCreateSecret?: () => void;
}) {
  const allowedKeys = keys.filter((k) => isAllowedConnectorSecretPurpose(k.purpose));
  const selectedKey = value !== '' ? keys.find((k) => k.id === value) : undefined;
  const hasDisallowedSelectedKey = Boolean(
    selectedKey && !isAllowedConnectorSecretPurpose(selectedKey.purpose),
  );
  const hasUnknownSelectedKey = value !== '' && !selectedKey;
  const hint = (
    <>
      Credentials are envelope-encrypted via Keys &amp; Secrets or{' '}
      <code className="font-mono">/api/keys</code>. Only{' '}
      <code className="font-mono">connection_credential</code> secrets can be attached, and an Admin
      can create new credentials.
    </>
  );

  if (canReadKeys) {
    const hintId = `${id}-hint`;
    const errorId = `${id}-error`;
    const describedBy = [hintId, error ? errorId : undefined].filter(Boolean).join(' ');
    return (
      <div>
        <div className="flex items-center gap-2">
          <label htmlFor={id} className="block text-xs font-medium text-slate-700">
            Secret Key
          </label>
          <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-800">
            connection_credential
          </span>
        </div>
        <div className="mt-1 flex items-center gap-2">
          <Select
            id={id}
            invalid={Boolean(error)}
            aria-describedby={describedBy}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            className="flex-1 min-w-0 rounded-md px-2.5 py-1.5 text-sm"
          >
            <option value="">None (ambient credentials)</option>
            {allowedKeys.map((k) => (
              <option key={k.id} value={k.id}>
                {k.name} (v{k.version} · {k.purpose})
              </option>
            ))}
            {hasDisallowedSelectedKey && selectedKey && (
              <option value={selectedKey.id}>
                ⚠ {selectedKey.name} ({selectedKey.purpose} · v{selectedKey.version} — not allowed
                for connectors)
              </option>
            )}
            {hasUnknownSelectedKey && (
              <option value={value}>⚠ {value} (not allowed for connectors)</option>
            )}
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
        <FieldError id={errorId} error={error} />
        {hasDisallowedSelectedKey && selectedKey ? (
          <p
            id={hintId}
            role="alert"
            className="mt-1.5 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-medium text-amber-800"
          >
            Selected key <span className="font-mono">{selectedKey.name}</span> has purpose{' '}
            <span className="font-mono">{selectedKey.purpose}</span> and cannot be used as a
            connector credential. Select a <code className="font-mono">connection_credential</code>{' '}
            secret.
          </p>
        ) : hasUnknownSelectedKey ? (
          <p
            id={hintId}
            role="alert"
            className="mt-1.5 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-medium text-amber-800"
          >
            Selected key <span className="font-mono">{value}</span> is not an available{' '}
            <code className="font-mono">connection_credential</code> secret and cannot be used as a
            connector credential. Select a <code className="font-mono">connection_credential</code>{' '}
            secret.
          </p>
        ) : (
          <p id={hintId} className="mt-1 text-[11px] text-slate-500">
            {hint}
          </p>
        )}
      </div>
    );
  }

  return (
    <FormField id={id} label="Secret ID (optional UUID)" error={error} hint={hint}>
      {(controlProps) => (
        <TextInput
          {...controlProps}
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="e.g. 00000000-0000-4000-8013-000000000001"
          className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
        />
      )}
    </FormField>
  );
}

function AdvancedJsonDisclosure({
  id,
  value,
  onChange,
  error,
  placeholder,
}: {
  id: string;
  value: string;
  onChange: (next: string) => void;
  error?: string;
  placeholder: string;
}) {
  const [open, setOpen] = useState(() => value.trim().length > 0);
  const isOpen = open || Boolean(error);
  const parsed = parseAdvancedJson(value);
  const customKeyCount = parsed.value ? Object.keys(parsed.value).length : 0;

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-expanded={isOpen}
          onClick={() => setOpen((prev) => !prev)}
          className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900"
        >
          {isOpen ? (
            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          Advanced JSON (optional, no secrets)
        </button>
        {customKeyCount > 0 && (
          <span className="text-[11px] font-medium text-slate-500">
            {customKeyCount} custom {customKeyCount === 1 ? 'key' : 'keys'}
          </span>
        )}
      </div>
      {isOpen && (
        <FormField
          id={id}
          label="Advanced JSON (optional, no secrets)"
          srOnlyLabel
          hint="Deleting a key here removes it on save."
          error={error}
          className="mt-2"
        >
          {(controlProps) => (
            <TextArea
              {...controlProps}
              rows={2}
              value={value}
              onChange={(e) => onChange(e.target.value)}
              placeholder={placeholder}
              className="w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
            />
          )}
        </FormField>
      )}
    </div>
  );
}

export function ConnectionStructuredFields({
  idPrefix,
  value,
  onChange,
  fieldErrors = {},
  canReadKeys,
  canManageKeys,
  keys,
  onCreateSecret,
}: {
  idPrefix: string;
  value: ConnectionFormState;
  onChange: (next: ConnectionFormState) => void;
  fieldErrors?: ConnectionFieldErrors;
  canReadKeys: boolean;
  canManageKeys: boolean;
  keys: readonly SecretRef[];
  onCreateSecret?: () => void;
}) {
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <FormField id={`${idPrefix}-name`} label="Connection Name" error={fieldErrors.name}>
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="text"
              required
              value={value.name}
              onChange={(e) => onChange({ ...value, name: e.target.value })}
              placeholder="e.g. local-clinical-bak"
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
            />
          )}
        </FormField>
        <FormField id={`${idPrefix}-kind`} label="Source Kind">
          {(controlProps) => (
            <Select
              {...controlProps}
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
          )}
        </FormField>
      </div>

      {value.kind === 'mssql-bak' ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <FormField
            id={`${idPrefix}-uri`}
            label="Backup URI"
            error={fieldErrors.uri}
            hint="Enter a relative path (e.g. sample.bak) or a file:/// URI inside the configured backup directory. Cloud URIs and PostgreSQL discovery are not yet enabled on workers."
            className="sm:col-span-2"
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="text"
                required
                value={value.uri}
                onChange={(e) => onChange({ ...value, uri: e.target.value })}
                placeholder="sample.bak or file:///var/lib/unbak/backups/sample.bak"
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
          </FormField>
          <FormField
            id={`${idPrefix}-database-filter`}
            label="Database Filter (optional)"
            className="sm:col-span-2"
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="text"
                value={value.databaseFilter}
                onChange={(e) => onChange({ ...value, databaseFilter: e.target.value })}
                placeholder="e.g. ClaimsDB"
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
          </FormField>
          <FormField id={`${idPrefix}-endpoint-url`} label="Endpoint URL (optional)">
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="text"
                value={value.endpointUrl}
                onChange={(e) => onChange({ ...value, endpointUrl: e.target.value })}
                placeholder="https://s3.synthetic.example"
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
          </FormField>
          <FormField id={`${idPrefix}-region`} label="Region (optional)">
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="text"
                value={value.region}
                onChange={(e) => onChange({ ...value, region: e.target.value })}
                placeholder="us-east-1"
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
          </FormField>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <FormField id={`${idPrefix}-host`} label="Host" error={fieldErrors.host}>
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="text"
                required
                value={value.host}
                onChange={(e) => onChange({ ...value, host: e.target.value })}
                placeholder="pg.synthetic.example"
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
          </FormField>
          <FormField id={`${idPrefix}-port`} label="Port" error={fieldErrors.port}>
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="text"
                inputMode="numeric"
                value={value.port}
                onChange={(e) => onChange({ ...value, port: e.target.value })}
                placeholder="5432"
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
          </FormField>
          <FormField id={`${idPrefix}-database`} label="Database" error={fieldErrors.database}>
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="text"
                required
                value={value.database}
                onChange={(e) => onChange({ ...value, database: e.target.value })}
                placeholder="claims"
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
          </FormField>
          <FormField id={`${idPrefix}-sslmode`} label="SSL Mode">
            {(controlProps) => (
              <Select
                {...controlProps}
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
            )}
          </FormField>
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
        error={fieldErrors.advancedJson}
        placeholder='{"connect_timeout_secs": 15}'
      />

      <SecretKeyField
        id={`${idPrefix}-secret`}
        value={value.secretId}
        onChange={(secretId) => onChange({ ...value, secretId })}
        error={fieldErrors.secretId}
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
  fieldErrors = {},
  canReadKeys,
  canManageKeys,
  keys,
  onCreateSecret,
}: {
  idPrefix: string;
  value: SinkFormState;
  onChange: (next: SinkFormState) => void;
  fieldErrors?: SinkFieldErrors;
  canReadKeys: boolean;
  canManageKeys: boolean;
  keys: readonly SecretRef[];
  onCreateSecret?: () => void;
}) {
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <FormField id={`${idPrefix}-name`} label="Sink Name" error={fieldErrors.name}>
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="text"
              required
              value={value.name}
              onChange={(e) => onChange({ ...value, name: e.target.value })}
              placeholder="e.g. iceberg-sandbox"
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
            />
          )}
        </FormField>
        <FormField id={`${idPrefix}-kind`} label="Sink Engine">
          {(controlProps) => (
            <Select
              {...controlProps}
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
          )}
        </FormField>
      </div>

      {value.kind === 'clickhouse' ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <FormField id={`${idPrefix}-endpoint`} label="Endpoint URL" error={fieldErrors.endpoint}>
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="text"
                required
                value={value.endpoint}
                onChange={(e) => onChange({ ...value, endpoint: e.target.value })}
                placeholder="http://clickhouse.synthetic.example:8123"
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
          </FormField>
          <FormField id={`${idPrefix}-database`} label="Database" error={fieldErrors.database}>
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="text"
                required
                value={value.database}
                onChange={(e) => onChange({ ...value, database: e.target.value })}
                placeholder="clinical_sandbox"
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
          </FormField>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <FormField
            id={`${idPrefix}-object-store-url`}
            label="Object Store URL"
            error={fieldErrors.objectStoreUrl}
            className="sm:col-span-2"
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="text"
                required
                value={value.objectStoreUrl}
                onChange={(e) => onChange({ ...value, objectStoreUrl: e.target.value })}
                placeholder="s3://synthetic-warehouse/iceberg/"
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
          </FormField>
          <FormField id={`${idPrefix}-namespace`} label="Namespace" error={fieldErrors.namespace}>
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="text"
                required
                value={value.namespace}
                onChange={(e) => onChange({ ...value, namespace: e.target.value })}
                placeholder="claims_lake"
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
          </FormField>
          <FormField id={`${idPrefix}-catalog-uri`} label="Catalog URI (optional)">
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="text"
                value={value.catalogUri}
                onChange={(e) => onChange({ ...value, catalogUri: e.target.value })}
                placeholder="https://catalog.synthetic.example"
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
          </FormField>
        </div>
      )}

      <AdvancedJsonDisclosure
        id={`${idPrefix}-advanced-json`}
        value={value.advancedJson}
        onChange={(advancedJson) => onChange({ ...value, advancedJson })}
        error={fieldErrors.advancedJson}
        placeholder='{"retries": 3}'
      />

      <SecretKeyField
        id={`${idPrefix}-secret`}
        value={value.secretId}
        onChange={(secretId) => onChange({ ...value, secretId })}
        error={fieldErrors.secretId}
        canReadKeys={canReadKeys}
        canManageKeys={canManageKeys}
        keys={keys}
        onCreateSecret={onCreateSecret}
      />
    </div>
  );
}

export function TestResultBox({
  result,
  onDismiss,
  returnFocusRef,
  onRetry,
  retrying = false,
  onSaveWithoutLiveVerification,
  savingWithoutLiveVerification = false,
}: {
  result: ConnectionTestResponse;
  onDismiss?: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onRetry?: () => void;
  retrying?: boolean;
  onSaveWithoutLiveVerification?: () => void;
  savingWithoutLiveVerification?: boolean;
}) {
  const headingId = useId();
  const pendingFocusRestoreRef = useRef(false);
  const returnFocusRefRef = useRef(returnFocusRef);

  useEffect(() => {
    returnFocusRefRef.current = returnFocusRef;
  }, [returnFocusRef]);

  useEffect(() => {
    return () => {
      if (pendingFocusRestoreRef.current) {
        pendingFocusRestoreRef.current = false;
        const active = document.activeElement;
        if (active === null || active === document.body) {
          restoreFocusOrFallback(returnFocusRefRef.current);
        }
      }
    };
  }, []);

  const handleDismiss = () => {
    pendingFocusRestoreRef.current = true;
    onDismiss?.();
  };

  const isVerifiedPass = result.ok && result.status === 'pass';
  const isPartial = !isVerifiedPass && result.status === 'warning';

  const statusLabel = isVerifiedPass
    ? 'Verification passed'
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
            className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-semibold ${pillClass}`}
          >
            {statusLabel}
          </span>
          {result.worker_id ? (
            <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-[11px] font-medium text-slate-600">
              {result.worker_id}
            </span>
          ) : result.job_id ? (
            <span className="rounded bg-amber-50 px-2 py-0.5 font-mono text-[11px] font-medium text-amber-800">
              Queued for worker
            </span>
          ) : null}
          <span className="font-mono text-[11px] text-slate-500">{result.total_latency_ms} ms</span>
        </div>
        {onDismiss && (
          <button
            type="button"
            onClick={handleDismiss}
            aria-label="Dismiss test result"
            className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>

      <ul className="space-y-2.5 px-3.5 py-3">
        {result.steps.map((step, idx) => (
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
            {step.latency_ms != null && step.status !== 'skipped' && (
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
