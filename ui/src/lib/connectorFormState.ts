import type { Connection, SecretRef, SinkRecord } from '../api/types';
import { normalizeWorkerZoneOrNull, validateWorkerZone } from './workerZone';
import { hasPemCertificateBlock } from './pemValidation';
import type { SecretPurposeValue } from './secretMetadata';
import {
  AZURE_ACCOUNT_NAME_RE,
  S3_SCHEME_RE,
  STORAGE_SCHEME_RE,
  hasParentDirTraversal,
  parseAzureUri,
} from './storageUri';

export const SOURCE_KINDS = [
  { value: 'mssql-bak', label: 'SQL Server backup (.bak)' },
  { value: 'postgres', label: 'PostgreSQL' },
] as const;

export const SINK_KINDS = [
  { value: 'clickhouse', label: 'ClickHouse' },
  { value: 'iceberg', label: 'Apache Iceberg' },
] as const;

export const PG_SSL_MODES = ['require', 'verify-full', 'verify-ca', 'prefer', 'disable'] as const;

export type SshTunnelMethod = 'none' | 'ssh_key' | 'password';

export const SSH_TUNNEL_METHODS: readonly { value: SshTunnelMethod; label: string }[] = [
  { value: 'none', label: 'No Tunnel' },
  { value: 'ssh_key', label: 'SSH Key Authentication' },
  { value: 'password', label: 'Password Authentication' },
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HTTP_SCHEME_RE = /^https?:\/\//;
const SSH_FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/=]{43,44}$/;

export function nextAccountNameForUriChange(
  prevUri: string,
  nextUri: string,
  currentAccountName: string,
): string {
  const prevParsed = parseAzureUri(prevUri).account;
  const nextParsed = parseAzureUri(nextUri).account;
  const trimmed = currentAccountName.trim();
  if (nextParsed && (!trimmed || trimmed === prevParsed)) {
    return nextParsed;
  }
  return currentAccountName;
}

export function parseSshTunnelMethod(value: unknown): SshTunnelMethod {
  if (typeof value !== 'string') return 'none';
  const normalized = value.trim().toLowerCase();
  if (normalized === 'ssh_key') return 'ssh_key';
  if (normalized === 'password') return 'password';
  return 'none';
}

const PRIVATE_KEY_PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;

export function isPgVerifySslMode(sslMode: string): boolean {
  return sslMode === 'verify-ca' || sslMode === 'verify-full';
}

export function isPgTlsEnabledSslMode(sslMode: string): boolean {
  return sslMode.trim().toLowerCase() !== 'disable';
}

export type SshTunnelFieldKey =
  | 'sshTunnelHost'
  | 'sshTunnelPort'
  | 'sshTunnelUser'
  | 'sshTunnelHostKeyFingerprint'
  | 'sshTunnelSecretId';

export interface SshTunnelFormFields {
  sshTunnelMethod: SshTunnelMethod;
  sshTunnelHost: string;
  sshTunnelPort: string;
  sshTunnelUser: string;
  sshTunnelHostKeyFingerprint: string;
  sshTunnelSecretId: string;
}

const SSH_TUNNEL_FIELD_ID_SUFFIX: Record<SshTunnelFieldKey, string> = {
  sshTunnelHost: 'ssh-tunnel-host',
  sshTunnelPort: 'ssh-tunnel-port',
  sshTunnelUser: 'ssh-tunnel-user',
  sshTunnelHostKeyFingerprint: 'ssh-tunnel-fingerprint',
  sshTunnelSecretId: 'ssh-tunnel-secret',
};

export interface UrlAliasConflict {
  canonicalKey: string;
  canonicalValue: string;
  aliasKey: string;
  aliasValue: string;
}

type ConnectionAliasFieldKey = 'endpointUrl';
type SinkAliasFieldKey = 'endpoint' | 'catalogUri' | 'endpointUrl';

export interface ConnectionFormState extends SshTunnelFormFields {
  name: string;
  kind: string;
  uri: string;
  accountName: string;
  databaseFilter: string;
  endpointUrl: string;
  region: string;
  host: string;
  port: string;
  database: string;
  sslMode: string;
  caCertificate: string;
  tlsClientSecretId: string;
  replicationSlot: string;
  publicationName: string;
  initialSnapshotMode: string;
  secretId: string;
  workerZone?: string | null;
  advancedJson: string;
  aliasConflicts?: Partial<Record<ConnectionAliasFieldKey, UrlAliasConflict>>;
}

export interface SinkFormState extends SshTunnelFormFields {
  name: string;
  kind: string;
  endpoint: string;
  database: string;
  objectStoreUrl: string;
  accountName: string;
  region: string;
  namespace: string;
  catalogUri: string;
  endpointUrl: string;
  secretId: string;
  workerZone?: string | null;
  advancedJson: string;
  aliasConflicts?: Partial<Record<SinkAliasFieldKey, UrlAliasConflict>>;
}

const SSH_TUNNEL_CONFIG_KEYS = [
  'ssh_tunnel_method',
  'ssh_tunnel_host',
  'ssh_tunnel_port',
  'ssh_tunnel_user',
  'ssh_tunnel_host_key_fingerprint',
] as const;

const EMPTY_KEY_SET: ReadonlySet<string> = new Set();

const KNOWN_CONN_KEYS_BY_KIND: Readonly<Record<string, ReadonlySet<string>>> = {
  'mssql-bak': new Set([
    'uri',
    'account_name',
    'database_filter',
    'endpoint_url',
    'endpoint',
    'region',
  ]),
  postgres: new Set([
    'host',
    'port',
    'database',
    'sslmode',
    'ca_certificate',
    'tls_client_secret_id',
    'replication_slot',
    'publication_name',
    'initial_snapshot_mode',
    ...SSH_TUNNEL_CONFIG_KEYS,
  ]),
};

const KNOWN_SINK_KEYS_BY_KIND: Readonly<Record<string, ReadonlySet<string>>> = {
  clickhouse: new Set(['endpoint', 'url', 'database', ...SSH_TUNNEL_CONFIG_KEYS]),
  iceberg: new Set([
    'namespace',
    'account_name',
    'region',
    'catalog_uri',
    'catalog_url',
    'endpoint_url',
    'endpoint',
  ]),
};

function getKnownConnKeys(kind: string): ReadonlySet<string> {
  return KNOWN_CONN_KEYS_BY_KIND[kind] ?? EMPTY_KEY_SET;
}

function getKnownSinkKeys(kind: string): ReadonlySet<string> {
  return KNOWN_SINK_KEYS_BY_KIND[kind] ?? EMPTY_KEY_SET;
}

function resolveUrlAlias(
  cfg: Record<string, unknown>,
  canonicalKey: string,
  aliasKey: string,
): { value: string; conflict?: UrlAliasConflict } {
  const canonicalValue = asString(cfg[canonicalKey]).trim();
  const aliasValue = asString(cfg[aliasKey]).trim();
  if (canonicalValue && aliasValue && canonicalValue !== aliasValue) {
    return {
      value: canonicalValue,
      conflict: {
        canonicalKey,
        canonicalValue,
        aliasKey,
        aliasValue,
      },
    };
  }
  return { value: canonicalValue || aliasValue };
}

export function clearAliasConflict<K extends string>(
  conflicts: Partial<Record<K, UrlAliasConflict>> | undefined,
  key: K,
): Partial<Record<K, UrlAliasConflict>> {
  if (!conflicts || !(key in conflicts)) return conflicts ?? {};
  const next: Partial<Record<K, UrlAliasConflict>> = { ...conflicts };
  delete next[key];
  return next;
}

/** Parse optional extra JSON fields from the Advanced JSON disclosure. Secrets never go here. */
export function parseAdvancedJson(text: string): {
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

const emptySshTunnelFields = (): SshTunnelFormFields => ({
  sshTunnelMethod: 'none',
  sshTunnelHost: '',
  sshTunnelPort: '22',
  sshTunnelUser: '',
  sshTunnelHostKeyFingerprint: '',
  sshTunnelSecretId: '',
});

function extractAdvancedJson(cfg: Record<string, unknown>, knownKeys: ReadonlySet<string>): string {
  const customConfig: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cfg)) {
    if (!knownKeys.has(k)) customConfig[k] = v;
  }
  return Object.keys(customConfig).length > 0 ? JSON.stringify(customConfig, null, 2) : '';
}

function hydrateSshTunnelFields(
  cfg: Record<string, unknown>,
  sshTunnelSecretId: string | null | undefined,
): SshTunnelFormFields {
  return {
    sshTunnelMethod: parseSshTunnelMethod(cfg.ssh_tunnel_method),
    sshTunnelHost: asString(cfg.ssh_tunnel_host),
    sshTunnelPort:
      typeof cfg.ssh_tunnel_port === 'number' || typeof cfg.ssh_tunnel_port === 'string'
        ? String(cfg.ssh_tunnel_port)
        : '22',
    sshTunnelUser: asString(cfg.ssh_tunnel_user),
    sshTunnelHostKeyFingerprint: asString(cfg.ssh_tunnel_host_key_fingerprint),
    sshTunnelSecretId: sshTunnelSecretId ?? '',
  };
}

export function emptyConnectionForm(kind: string = SOURCE_KINDS[0].value): ConnectionFormState {
  return {
    name: '',
    kind,
    uri: '',
    accountName: '',
    databaseFilter: '',
    endpointUrl: '',
    region: '',
    host: '',
    port: '5432',
    database: '',
    sslMode: PG_SSL_MODES[0],
    caCertificate: '',
    tlsClientSecretId: '',
    replicationSlot: '',
    publicationName: '',
    initialSnapshotMode: 'initial',
    secretId: '',
    workerZone: null,
    ...emptySshTunnelFields(),
    advancedJson: '',
    aliasConflicts: {},
  };
}

export function connectionToForm(conn: Connection): ConnectionFormState {
  const cfg = asRecord(conn.config);
  const aliasConflicts: Partial<Record<ConnectionAliasFieldKey, UrlAliasConflict>> = {};
  const isMssqlBak = conn.kind === 'mssql-bak';
  const isPostgres = conn.kind === 'postgres';

  let endpointUrl = '';
  if (isMssqlBak) {
    const resolved = resolveUrlAlias(cfg, 'endpoint_url', 'endpoint');
    endpointUrl = resolved.value;
    if (resolved.conflict) aliasConflicts.endpointUrl = resolved.conflict;
  }

  return {
    name: conn.name,
    kind: conn.kind,
    uri: isMssqlBak ? asString(cfg.uri) : '',
    accountName: isMssqlBak ? asString(cfg.account_name) : '',
    databaseFilter: isMssqlBak ? asString(cfg.database_filter) : '',
    endpointUrl,
    region: isMssqlBak ? asString(cfg.region) : '',
    host: isPostgres ? asString(cfg.host) : '',
    port:
      isPostgres && (typeof cfg.port === 'number' || typeof cfg.port === 'string')
        ? String(cfg.port)
        : '5432',
    database: isPostgres ? asString(cfg.database) : '',
    sslMode: isPostgres ? asString(cfg.sslmode) || PG_SSL_MODES[0] : PG_SSL_MODES[0],
    caCertificate: isPostgres ? asString(cfg.ca_certificate) : '',
    tlsClientSecretId: isPostgres ? asString(cfg.tls_client_secret_id) : '',
    replicationSlot: isPostgres ? asString(cfg.replication_slot) : '',
    publicationName: isPostgres ? asString(cfg.publication_name) : '',
    initialSnapshotMode: isPostgres ? asString(cfg.initial_snapshot_mode) || 'initial' : 'initial',
    secretId: conn.secret_id ?? '',
    workerZone: normalizeWorkerZoneOrNull(conn.worker_zone),
    ...(isPostgres
      ? hydrateSshTunnelFields(cfg, conn.ssh_tunnel_secret_id)
      : emptySshTunnelFields()),
    advancedJson: extractAdvancedJson(cfg, getKnownConnKeys(conn.kind)),
    aliasConflicts,
  };
}

function validateAndApplySshTunnelConfig(
  form: SshTunnelFormFields,
  config: Record<string, unknown>,
  opts: { validateUuid: boolean; keys?: readonly SecretRef[] },
  recordError: (field: SshTunnelFieldKey, message: string) => void,
): string | null {
  if (form.sshTunnelMethod === 'none') {
    return null;
  }
  const host = form.sshTunnelHost.trim();
  const portText = form.sshTunnelPort.trim() || '22';
  const portNum = Number(portText);
  const user = form.sshTunnelUser.trim();
  const fingerprint = form.sshTunnelHostKeyFingerprint.trim();
  const sshSecretId = form.sshTunnelSecretId.trim() || null;

  let hasError = false;
  if (!host) {
    recordError('sshTunnelHost', 'Tunnel Host is required when SSH tunneling is enabled.');
    hasError = true;
  } else if (host.includes('://') || /\s/.test(host)) {
    recordError('sshTunnelHost', 'Tunnel Host must be a bare hostname or IP address.');
    hasError = true;
  }
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    recordError('sshTunnelPort', 'Tunnel Port must be an integer between 1 and 65535.');
    hasError = true;
  }
  if (!user) {
    recordError('sshTunnelUser', 'Tunnel User is required when SSH tunneling is enabled.');
    hasError = true;
  }
  if (!fingerprint) {
    recordError(
      'sshTunnelHostKeyFingerprint',
      'Host Key Fingerprint (SHA256:...) is required to prevent MITM attacks.',
    );
    hasError = true;
  } else if (!SSH_FINGERPRINT_RE.test(fingerprint)) {
    recordError(
      'sshTunnelHostKeyFingerprint',
      'Host Key Fingerprint must be a pinned SHA256:<base64> fingerprint (from ssh-keyscan | ssh-keygen -lf -).',
    );
    hasError = true;
  }
  if (!sshSecretId) {
    recordError(
      'sshTunnelSecretId',
      'SSH Tunnel Secret is required when SSH tunneling is enabled.',
    );
    hasError = true;
  } else if (opts.validateUuid && !UUID_RE.test(sshSecretId)) {
    recordError(
      'sshTunnelSecretId',
      'SSH Tunnel Secret ID must be a valid UUID (e.g. xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).',
    );
    hasError = true;
  } else if (opts.keys) {
    const selectedSshKey = opts.keys.find((k) => k.id === sshSecretId);
    if (selectedSshKey && selectedSshKey.purpose !== 'ssh_tunnel_credential') {
      recordError(
        'sshTunnelSecretId',
        `Selected key ${selectedSshKey.name} has purpose ${selectedSshKey.purpose} and cannot be used for SSH tunneling. Select an ssh_tunnel_credential secret.`,
      );
      hasError = true;
    }
  }

  if (!hasError) {
    config.ssh_tunnel_method = form.sshTunnelMethod;
    config.ssh_tunnel_host = host;
    config.ssh_tunnel_port = portNum;
    config.ssh_tunnel_user = user;
    config.ssh_tunnel_host_key_fingerprint = fingerprint;
  }
  return sshSecretId;
}

type ObjectStorageFieldKey = 'endpointUrl' | 'accountName';
export type AzureUriInfo = ReturnType<typeof parseAzureUri>;

export interface ObjectStorageFormFields {
  accountName: string;
  endpointUrl: string;
  region: string;
  aliasConflicts?: { endpointUrl?: UrlAliasConflict };
}

function validateObjectStorageFields(
  form: Pick<ObjectStorageFormFields, 'endpointUrl' | 'accountName' | 'aliasConflicts'>,
  azureInfo: AzureUriInfo,
  recordError: (field: ObjectStorageFieldKey, message: string) => void,
): { endpointUrl: string; accountName: string } {
  const endpointUrl = form.endpointUrl.trim();
  const accountName = form.accountName.trim();
  if (form.aliasConflicts?.endpointUrl) {
    recordError(
      'endpointUrl',
      'Resolve the conflicting endpoint_url and endpoint values before saving.',
    );
  } else if (endpointUrl && !HTTP_SCHEME_RE.test(endpointUrl)) {
    recordError('endpointUrl', 'Endpoint URL must start with http:// or https://.');
  }
  if (azureInfo.isAzure) {
    if (azureInfo.account && accountName && accountName.toLowerCase() !== azureInfo.account) {
      recordError(
        'accountName',
        `Storage Account Name (${accountName}) does not match URI authority (${azureInfo.account}).`,
      );
    } else if (!endpointUrl && !azureInfo.account && !accountName) {
      recordError(
        'accountName',
        'Storage Account Name is required for Azure URIs unless a custom Endpoint URL or @<account> URI authority is provided.',
      );
    } else if (!endpointUrl && accountName && !AZURE_ACCOUNT_NAME_RE.test(accountName)) {
      recordError(
        'accountName',
        'Storage Account Name must be 3 to 24 lowercase letters and numbers (a-z, 0-9).',
      );
    }
  }
  return { endpointUrl, accountName };
}

export type ConnectionFieldKey =
  | 'name'
  | 'uri'
  | 'accountName'
  | 'endpointUrl'
  | 'host'
  | 'port'
  | 'database'
  | 'caCertificate'
  | 'tlsClientSecretId'
  | 'replicationSlot'
  | 'publicationName'
  | 'initialSnapshotMode'
  | 'advancedJson'
  | 'secretId'
  | 'workerZone'
  | SshTunnelFieldKey;

export type ConnectionFieldErrors = Partial<Record<ConnectionFieldKey, string>>;

type CommonConnectorFieldKey = 'name' | 'secretId' | 'advancedJson';

function validateCommonConnectorFields<K extends string>(
  form: { name: string; kind: string; secretId: string; advancedJson: string },
  opts: {
    requireName: boolean;
    validateUuid: boolean;
    nameLabel: string;
    targetKind: 'connection' | 'sink';
    keys?: readonly SecretRef[];
  },
) {
  const fieldErrors: Partial<Record<K | CommonConnectorFieldKey, string>> = {};
  let firstInvalidField: (K | CommonConnectorFieldKey) | undefined;
  const recordError = (field: K | CommonConnectorFieldKey, message: string) => {
    if (!fieldErrors[field]) {
      fieldErrors[field] = message;
      if (!firstInvalidField) firstInvalidField = field;
    }
  };

  const name = form.name.trim();
  if (opts.requireName && !name) {
    recordError('name', `${opts.nameLabel} is required.`);
  }

  const secretId = form.secretId.trim() || null;
  if (secretId) {
    if (opts.validateUuid && !UUID_RE.test(secretId)) {
      recordError(
        'secretId',
        'Secret ID must be a valid UUID (e.g. xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).',
      );
    } else if (opts.keys) {
      const selectedKey = opts.keys.find((k) => k.id === secretId);
      const allowedPurposes = allowedConnectorSecretPurposes(opts.targetKind, form.kind);
      if (selectedKey && !allowedPurposes.includes(selectedKey.purpose)) {
        recordError(
          'secretId',
          `Selected key ${selectedKey.name} has purpose ${selectedKey.purpose} and cannot be used as a ${opts.targetKind} credential. Allowed purposes: ${allowedPurposes.join(', ')}.`,
        );
      }
    }
  }

  const advanced = parseAdvancedJson(form.advancedJson);
  if (advanced.error) {
    recordError('advancedJson', advanced.error);
  }

  return {
    fieldErrors,
    getFirstInvalidField: () => firstInvalidField,
    recordError,
    name,
    secretId,
    config: { ...(advanced.value ?? {}) },
  };
}

export const CONNECTION_FIELD_ID_SUFFIX: Record<ConnectionFieldKey, string> = {
  name: 'name',
  uri: 'uri',
  accountName: 'account-name',
  endpointUrl: 'endpoint-url',
  host: 'host',
  port: 'port',
  database: 'database',
  caCertificate: 'ca-certificate',
  tlsClientSecretId: 'tls-client-secret',
  replicationSlot: 'replication-slot',
  publicationName: 'publication-name',
  initialSnapshotMode: 'initial-snapshot-mode',
  advancedJson: 'advanced-json',
  secretId: 'secret',
  workerZone: 'worker-zone-custom',
  ...SSH_TUNNEL_FIELD_ID_SUFFIX,
};

export function validateAndBuildConnectionPayload(
  form: ConnectionFormState,
  opts: { requireName: boolean; validateUuid: boolean; keys?: readonly SecretRef[] },
): {
  error?: string;
  fieldErrors?: ConnectionFieldErrors;
  firstInvalidField?: ConnectionFieldKey;
  name: string;
  kind: string;
  config: Record<string, unknown>;
  secret_id: string | null;
  ssh_tunnel_secret_id: string | null;
  worker_zone: string | null;
} {
  const { fieldErrors, getFirstInvalidField, recordError, name, secretId, config } =
    validateCommonConnectorFields<ConnectionFieldKey>(form, {
      ...opts,
      nameLabel: 'Connection Name',
      targetKind: 'connection',
    });
  if (form.kind === 'mssql-bak') {
    const uri = form.uri.trim();
    const azureInfo = parseAzureUri(uri);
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
      } else if (azureInfo.error) {
        recordError('uri', azureInfo.error);
      } else {
        config.uri = uri;
      }
    }
    if (form.databaseFilter.trim()) config.database_filter = form.databaseFilter.trim();
    const { endpointUrl, accountName } = validateObjectStorageFields(form, azureInfo, recordError);
    if (!fieldErrors.endpointUrl && endpointUrl) {
      config.endpoint_url = endpointUrl;
    }
    if (azureInfo.isAzure && !fieldErrors.accountName && accountName) {
      config.account_name = accountName;
    }
    if (!azureInfo.isAzure && form.region.trim()) config.region = form.region.trim();
  } else if (form.kind === 'postgres') {
    const host = form.host.trim();
    const database = form.database.trim();
    const portText = form.port.trim() || '5432';
    const portNum = Number(portText);
    const sslMode = form.sslMode || PG_SSL_MODES[0];
    const caPem = form.caCertificate.trim();
    const tlsClientSecretId = form.tlsClientSecretId.trim();
    const replicationSlot = form.replicationSlot.trim();
    const publicationName = form.publicationName.trim();
    const initialSnapshotMode = (form.initialSnapshotMode || 'initial').trim();
    if (!host) {
      recordError('host', 'Host is required for PostgreSQL sources.');
    }
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      recordError('port', 'Port must be an integer between 1 and 65535.');
    }
    if (!database) {
      recordError('database', 'Database is required for PostgreSQL sources.');
    }
    if (replicationSlot && !/^[a-z0-9_]{1,63}$/.test(replicationSlot)) {
      recordError(
        'replicationSlot',
        'Replication slot must be 1–63 lowercase alphanumeric or underscore characters ([a-z0-9_]).',
      );
    }
    if (publicationName && !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(publicationName)) {
      recordError(
        'publicationName',
        'Publication name must be a valid PostgreSQL identifier (1–63 characters of [A-Za-z0-9_], starting with a letter or underscore).',
      );
    }
    if (Boolean(replicationSlot) !== Boolean(publicationName)) {
      if (!replicationSlot) {
        recordError(
          'replicationSlot',
          'Replication slot is required when a publication name is configured for WAL CDC.',
        );
      } else {
        recordError(
          'publicationName',
          'Publication name is required when a replication slot is configured for WAL CDC.',
        );
      }
    }
    if (
      initialSnapshotMode &&
      initialSnapshotMode !== 'initial' &&
      initialSnapshotMode !== 'never' &&
      initialSnapshotMode !== 'always'
    ) {
      recordError(
        'initialSnapshotMode',
        'Initial snapshot mode must be initial, never, or always.',
      );
    }
    if (isPgTlsEnabledSslMode(sslMode)) {
      if (isPgVerifySslMode(sslMode) && !caPem) {
        recordError(
          'caCertificate',
          `CA Certificate (PEM) is required when SSL Mode is ${sslMode}.`,
        );
      } else if (caPem) {
        if (PRIVATE_KEY_PEM_RE.test(caPem)) {
          recordError(
            'caCertificate',
            'CA Certificate must not contain a private key. Store client keys in an envelope-encrypted mTLS secret instead (ADR 0008).',
          );
        } else if (!hasPemCertificateBlock(caPem)) {
          recordError(
            'caCertificate',
            'CA Certificate must contain at least one PEM certificate block (-----BEGIN CERTIFICATE----- ... -----END CERTIFICATE-----).',
          );
        }
      }
      if (tlsClientSecretId) {
        if (opts.validateUuid && !UUID_RE.test(tlsClientSecretId)) {
          recordError(
            'tlsClientSecretId',
            'TLS Client Certificate Secret ID must be a valid UUID (e.g. xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).',
          );
        } else if (opts.keys) {
          const selectedTlsKey = opts.keys.find((k) => k.id === tlsClientSecretId);
          if (selectedTlsKey && selectedTlsKey.purpose !== 'tls_client_cert') {
            recordError(
              'tlsClientSecretId',
              `Selected key ${selectedTlsKey.name} has purpose ${selectedTlsKey.purpose} and cannot be used for PostgreSQL mTLS. Select a tls_client_cert secret.`,
            );
          }
        }
      }
    }
    if (
      !fieldErrors.host &&
      !fieldErrors.port &&
      !fieldErrors.database &&
      !fieldErrors.caCertificate &&
      !fieldErrors.tlsClientSecretId &&
      !fieldErrors.replicationSlot &&
      !fieldErrors.publicationName &&
      !fieldErrors.initialSnapshotMode
    ) {
      config.host = host;
      config.port = portNum;
      config.database = database;
      config.sslmode = sslMode;
      if (isPgTlsEnabledSslMode(sslMode)) {
        if (caPem) {
          config.ca_certificate = caPem;
        }
        if (tlsClientSecretId) {
          config.tls_client_secret_id = tlsClientSecretId;
        }
      }
      if (replicationSlot && publicationName) {
        config.replication_slot = replicationSlot;
        config.publication_name = publicationName;
        if (initialSnapshotMode) {
          config.initial_snapshot_mode = initialSnapshotMode;
        }
      }
    }
  }

  let sshTunnelSecretId: string | null = null;
  if (form.kind === 'postgres') {
    sshTunnelSecretId = validateAndApplySshTunnelConfig(form, config, opts, recordError);
  }

  const workerZoneValidation = validateWorkerZone(form.workerZone ?? '');
  if (!workerZoneValidation.ok) {
    recordError('workerZone', workerZoneValidation.error);
  }
  const workerZone = workerZoneValidation.ok ? workerZoneValidation.value : null;
  const firstInvalidField = getFirstInvalidField();
  if (firstInvalidField) {
    return {
      error: fieldErrors[firstInvalidField],
      fieldErrors,
      firstInvalidField,
      name,
      kind: form.kind,
      config: {},
      secret_id: fieldErrors.secretId ? null : secretId,
      ssh_tunnel_secret_id: fieldErrors.sshTunnelSecretId ? null : sshTunnelSecretId,
      worker_zone: workerZone,
    };
  }

  return {
    name,
    kind: form.kind,
    config,
    secret_id: secretId,
    ssh_tunnel_secret_id: sshTunnelSecretId,
    worker_zone: workerZone,
  };
}

export function emptySinkForm(kind: string = SINK_KINDS[0].value): SinkFormState {
  return {
    name: '',
    kind,
    endpoint: '',
    database: '',
    objectStoreUrl: '',
    accountName: '',
    region: '',
    namespace: '',
    catalogUri: '',
    endpointUrl: '',
    secretId: '',
    workerZone: null,
    ...emptySshTunnelFields(),
    advancedJson: '',
    aliasConflicts: {},
  };
}

export function sinkToForm(sink: SinkRecord): SinkFormState {
  const cfg = asRecord(sink.config);
  const aliasConflicts: Partial<Record<SinkAliasFieldKey, UrlAliasConflict>> = {};
  const isClickhouse = sink.kind === 'clickhouse';
  const isIceberg = sink.kind === 'iceberg';

  let endpoint = '';
  let catalogUri = '';
  let endpointUrl = '';

  if (isClickhouse) {
    const resolved = resolveUrlAlias(cfg, 'endpoint', 'url');
    endpoint = resolved.value;
    if (resolved.conflict) aliasConflicts.endpoint = resolved.conflict;
  } else if (isIceberg) {
    const resolvedCatalog = resolveUrlAlias(cfg, 'catalog_uri', 'catalog_url');
    catalogUri = resolvedCatalog.value;
    if (resolvedCatalog.conflict) aliasConflicts.catalogUri = resolvedCatalog.conflict;

    const resolvedEndpoint = resolveUrlAlias(cfg, 'endpoint_url', 'endpoint');
    endpointUrl = resolvedEndpoint.value;
    if (resolvedEndpoint.conflict) aliasConflicts.endpointUrl = resolvedEndpoint.conflict;
  }

  return {
    name: sink.name,
    kind: sink.kind,
    endpoint,
    database: isClickhouse ? asString(cfg.database) : '',
    objectStoreUrl: isIceberg ? (sink.object_store_url ?? '') : '',
    accountName: isIceberg ? asString(cfg.account_name) : '',
    region: isIceberg ? asString(cfg.region) : '',
    namespace: isIceberg ? asString(cfg.namespace) : '',
    catalogUri,
    endpointUrl,
    secretId: sink.secret_id ?? '',
    workerZone: normalizeWorkerZoneOrNull(sink.worker_zone),
    ...(isClickhouse
      ? hydrateSshTunnelFields(cfg, sink.ssh_tunnel_secret_id)
      : emptySshTunnelFields()),
    advancedJson: extractAdvancedJson(cfg, getKnownSinkKeys(sink.kind)),
    aliasConflicts,
  };
}

export type SinkFieldKey =
  | 'name'
  | 'endpoint'
  | 'database'
  | 'objectStoreUrl'
  | 'accountName'
  | 'namespace'
  | 'catalogUri'
  | 'endpointUrl'
  | 'advancedJson'
  | 'secretId'
  | 'workerZone'
  | SshTunnelFieldKey;

export type SinkFieldErrors = Partial<Record<SinkFieldKey, string>>;

export const SINK_FIELD_ID_SUFFIX: Record<SinkFieldKey, string> = {
  name: 'name',
  endpoint: 'endpoint',
  database: 'database',
  objectStoreUrl: 'object-store-url',
  accountName: 'account-name',
  namespace: 'namespace',
  catalogUri: 'catalog-uri',
  endpointUrl: 'endpoint-url',
  advancedJson: 'advanced-json',
  secretId: 'secret',
  workerZone: 'worker-zone-custom',
  ...SSH_TUNNEL_FIELD_ID_SUFFIX,
};

export function validateAndBuildSinkPayload(
  form: SinkFormState,
  opts: { requireName: boolean; validateUuid: boolean; keys?: readonly SecretRef[] },
): {
  error?: string;
  fieldErrors?: SinkFieldErrors;
  firstInvalidField?: SinkFieldKey;
  name: string;
  kind: string;
  config: Record<string, unknown>;
  object_store_url: string | null;
  secret_id: string | null;
  ssh_tunnel_secret_id: string | null;
  worker_zone: string | null;
} {
  const { fieldErrors, getFirstInvalidField, recordError, name, secretId, config } =
    validateCommonConnectorFields<SinkFieldKey>(form, {
      ...opts,
      nameLabel: 'Sink Name',
      targetKind: 'sink',
    });
  let objectStoreUrl: string | null = null;

  if (form.kind === 'clickhouse') {
    const endpoint = form.endpoint.trim();
    const database = form.database.trim();
    if (form.aliasConflicts?.endpoint) {
      recordError('endpoint', 'Resolve the conflicting endpoint and url values before saving.');
    } else if (!endpoint) {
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
    const azureInfo = parseAzureUri(url);
    const namespace = form.namespace.trim();
    const catalogUri = form.catalogUri.trim();
    const region = form.region.trim();
    if (!url) {
      recordError('objectStoreUrl', 'Object Store URL is required for Apache Iceberg sinks.');
    } else if (!STORAGE_SCHEME_RE.test(url)) {
      recordError(
        'objectStoreUrl',
        'Object Store URL must use s3://, gs://, az://, abfss://, or file://.',
      );
    } else if (azureInfo.error) {
      recordError('objectStoreUrl', azureInfo.error);
    }
    if (!namespace) {
      recordError('namespace', 'Namespace is required for Apache Iceberg sinks.');
    }
    if (form.aliasConflicts?.catalogUri) {
      recordError(
        'catalogUri',
        'Resolve the conflicting catalog_uri and catalog_url values before saving.',
      );
    } else if (catalogUri && !HTTP_SCHEME_RE.test(catalogUri)) {
      recordError('catalogUri', 'Catalog URI must start with http:// or https://.');
    }
    const { endpointUrl, accountName } = validateObjectStorageFields(form, azureInfo, recordError);
    if (
      !fieldErrors.objectStoreUrl &&
      !fieldErrors.namespace &&
      !fieldErrors.catalogUri &&
      !fieldErrors.endpointUrl &&
      !fieldErrors.accountName
    ) {
      objectStoreUrl = url;
      config.namespace = namespace;
      if (catalogUri) config.catalog_uri = catalogUri;
      if (endpointUrl) config.endpoint_url = endpointUrl;
      if (azureInfo.isAzure && accountName) config.account_name = accountName;
      if (S3_SCHEME_RE.test(url) && region) config.region = region;
    }
  }

  let sshTunnelSecretId: string | null = null;
  if (form.kind === 'clickhouse') {
    sshTunnelSecretId = validateAndApplySshTunnelConfig(form, config, opts, recordError);
  }

  const workerZoneValidation = validateWorkerZone(form.workerZone ?? '');
  if (!workerZoneValidation.ok) {
    recordError('workerZone', workerZoneValidation.error);
  }
  const workerZone = workerZoneValidation.ok ? workerZoneValidation.value : null;
  const firstInvalidField = getFirstInvalidField();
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
      ssh_tunnel_secret_id: fieldErrors.sshTunnelSecretId ? null : sshTunnelSecretId,
      worker_zone: workerZone,
    };
  }

  return {
    name,
    kind: form.kind,
    config,
    object_store_url: objectStoreUrl,
    secret_id: secretId,
    ssh_tunnel_secret_id: sshTunnelSecretId,
    worker_zone: workerZone,
  };
}

export const ALL_CONNECTOR_SECRET_PURPOSES = [
  'connection_credential',
  'sink_credential',
  'backup_cert',
  'connection_auth',
];

export function allowedConnectorSecretPurposes(
  targetKind: 'connection' | 'sink',
  connectorKind: string,
): readonly string[] {
  if (targetKind === 'sink') {
    return ['connection_credential', 'sink_credential', 'connection_auth'];
  }
  if (connectorKind.trim().toLowerCase() === 'mssql-bak') {
    return ['connection_credential', 'backup_cert', 'connection_auth'];
  }
  return ['connection_credential', 'connection_auth'];
}

export function creatableConnectorSecretPurposes(
  targetKind: 'connection' | 'sink',
  connectorKind: string,
): readonly SecretPurposeValue[] {
  return allowedConnectorSecretPurposes(targetKind, connectorKind).includes('backup_cert')
    ? ['connection_credential', 'backup_cert']
    : ['connection_credential'];
}
