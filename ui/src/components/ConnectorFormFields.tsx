import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleExclamationPoint,
  Copy,
  Info,
  LoaderCircle,
  Lock,
  ShieldCheck,
  TriangleExclamationPoint,
  X,
} from 'lucide-react';
import { ApiClientError } from '../api/client';
import type {
  Connection,
  ConnectionTestResponse,
  ProbeJob,
  ProbeStepResult,
  SecretRef,
  SinkRecord,
} from '../api/types';
import { useProbeJob } from '../api/hooks';
import { formatSecretPurposeLabel, type SecretPurposeValue } from '../lib/secretMetadata';
import {
  ActionButton,
  FieldError,
  FormField,
  OutlinedButton,
  Select,
  TextArea,
  TextInput,
} from './FormControls';
import { StepStatusIndicator } from './StepStatusIndicator';
import { QueryBackedSelect, type PickerQueryStatus } from './PickerQueryState';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { hasPemCertificateBlock } from '../lib/pemValidation';
import {
  AZURE_ACCOUNT_NAME_RE,
  S3_SCHEME_RE,
  STORAGE_SCHEME_RE,
  hasParentDirTraversal,
  parseAzureUri,
} from '../lib/storageUri';
import { useCopyFeedback } from '../lib/useCopyFeedback';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import type { ConnectorSecretBaseline } from './useConnectorResourceCrud';

const SOURCE_KINDS = [
  { value: 'mssql-bak', label: 'SQL Server backup (.bak)' },
  { value: 'postgres', label: 'PostgreSQL' },
] as const;

const SINK_KINDS = [
  { value: 'clickhouse', label: 'ClickHouse' },
  { value: 'iceberg', label: 'Apache Iceberg' },
] as const;

const PG_SSL_MODES = ['require', 'verify-full', 'verify-ca', 'prefer', 'disable'] as const;

export type SshTunnelMethod = 'none' | 'ssh_key' | 'password';

const SSH_TUNNEL_METHODS: readonly { value: SshTunnelMethod; label: string }[] = [
  { value: 'none', label: 'No Tunnel' },
  { value: 'ssh_key', label: 'SSH Key Authentication' },
  { value: 'password', label: 'Password Authentication' },
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HTTP_SCHEME_RE = /^https?:\/\//;
const SSH_FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/=]{43,44}$/;

function nextAccountNameForUriChange(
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

function parseSshTunnelMethod(value: unknown): SshTunnelMethod {
  if (typeof value !== 'string') return 'none';
  const normalized = value.trim().toLowerCase();
  if (normalized === 'ssh_key') return 'ssh_key';
  if (normalized === 'password') return 'password';
  return 'none';
}

const PRIVATE_KEY_PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;

function isPgVerifySslMode(sslMode: string): boolean {
  return sslMode === 'verify-ca' || sslMode === 'verify-full';
}

function isPgTlsEnabledSslMode(sslMode: string): boolean {
  return sslMode.trim().toLowerCase() !== 'disable';
}

type SshTunnelFieldKey =
  | 'sshTunnelHost'
  | 'sshTunnelPort'
  | 'sshTunnelUser'
  | 'sshTunnelHostKeyFingerprint'
  | 'sshTunnelSecretId';

interface SshTunnelFormFields {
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

function clearAliasConflict<K extends string>(
  conflicts: Partial<Record<K, UrlAliasConflict>> | undefined,
  key: K,
): Partial<Record<K, UrlAliasConflict>> {
  if (!conflicts || !(key in conflicts)) return conflicts ?? {};
  const next: Partial<Record<K, UrlAliasConflict>> = { ...conflicts };
  delete next[key];
  return next;
}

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
type AzureUriInfo = ReturnType<typeof parseAzureUri>;

interface ObjectStorageFormFields {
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
    };
  }

  return {
    name,
    kind: form.kind,
    config,
    secret_id: secretId,
    ssh_tunnel_secret_id: sshTunnelSecretId,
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
    };
  }

  return {
    name,
    kind: form.kind,
    config,
    object_store_url: objectStoreUrl,
    secret_id: secretId,
    ssh_tunnel_secret_id: sshTunnelSecretId,
  };
}

const ALL_CONNECTOR_SECRET_PURPOSES = [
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

function retainsBaselineSecret(baseline: string | undefined, current: string | undefined): boolean {
  const trimmedBaseline = baseline?.trim() ?? '';
  return trimmedBaseline !== '' && (current?.trim() ?? '') === trimmedBaseline;
}

function computeConnectorSecretLocks(opts: {
  mode: 'add' | 'edit';
  canManageKeys: boolean;
  baselineSecrets?: ConnectorSecretBaseline | null;
  secretId: string;
  sshTunnelSecretId?: string;
  tlsClientSecretId?: string;
}): { isTargetLocked: boolean; isBastionLocked: boolean } {
  if (opts.mode !== 'edit' || opts.canManageKeys || !opts.baselineSecrets) {
    return { isTargetLocked: false, isBastionLocked: false };
  }
  const retainsPrimary = retainsBaselineSecret(opts.baselineSecrets.secretId, opts.secretId);
  const retainsTls = retainsBaselineSecret(
    opts.baselineSecrets.tlsClientSecretId,
    opts.tlsClientSecretId,
  );
  const retainsSsh = retainsBaselineSecret(
    opts.baselineSecrets.sshTunnelSecretId,
    opts.sshTunnelSecretId,
  );
  return {
    isTargetLocked: retainsPrimary || retainsTls || retainsSsh,
    isBastionLocked: retainsSsh,
  };
}

const LOCKED_INPUT_CLASS = 'pr-8 bg-slate-100 text-slate-500 cursor-not-allowed';
const LOCKED_SELECT_CLASS = 'appearance-none pr-8 bg-slate-100 text-slate-500 cursor-not-allowed';

function LockedFieldControl({ locked, children }: { locked: boolean; children: ReactNode }) {
  return (
    <div className="relative mt-1">
      {children}
      {locked && (
        <Lock
          className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500"
          aria-hidden="true"
        />
      )}
    </div>
  );
}

function SecretTargetLockNotice() {
  return (
    <div
      role="status"
      className="flex items-start gap-2.5 rounded-lg border border-amber-300/80 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950"
    >
      <Lock className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
      <p className="leading-relaxed">
        Target, TLS, and bastion settings are locked while existing secrets are attached. Ask an
        Admin to update them, or select a different secret below to unlock.
      </p>
    </div>
  );
}

function SecretKeyField({
  id,
  value,
  onChange,
  error,
  clearedSecretNotice,
  canReadKeys,
  canManageKeys,
  keys,
  keysQueryStatus,
  allowedPurposes = ALL_CONNECTOR_SECRET_PURPOSES,
  onCreateSecret,
  label = 'Secret Key',
  fallbackLabel = 'Secret ID (optional UUID)',
  noneLabel = 'None (ambient credentials)',
  hintText,
}: {
  id: string;
  value: string;
  onChange: (next: string) => void;
  error?: string;
  clearedSecretNotice?: string | null;
  canReadKeys: boolean;
  canManageKeys: boolean;
  keys: readonly SecretRef[];
  keysQueryStatus?: PickerQueryStatus;
  allowedPurposes?: readonly string[];
  onCreateSecret?: () => void;
  label?: string;
  fallbackLabel?: string;
  noneLabel?: string;
  hintText?: ReactNode;
}) {
  const allowedKeys = keys.filter((k) => allowedPurposes.includes(k.purpose));
  const selectedKey = value !== '' ? keys.find((k) => k.id === value) : undefined;
  const hasDisallowedSelectedKey = Boolean(
    selectedKey && !allowedPurposes.includes(selectedKey.purpose),
  );
  const hasUnknownSelectedKey = value !== '' && !selectedKey;
  const hint = hintText ?? (
    <>
      Credentials are envelope-encrypted via Keys &amp; Secrets or{' '}
      <code className="font-mono">/api/keys</code> and never stored in config JSON.
    </>
  );

  if (canReadKeys) {
    const hintId = `${id}-hint`;
    const errorId = `${id}-error`;
    const describedBy = [hintId, error ? errorId : undefined].filter(Boolean).join(' ');
    return (
      <div data-guide-section="permissions">
        <label htmlFor={id} className="block text-xs font-medium text-slate-700">
          {label}
        </label>
        <div className="mt-1 flex items-start gap-2">
          <QueryBackedSelect
            id={id}
            isLoading={keysQueryStatus?.isLoading}
            error={keysQueryStatus?.error}
            isFetching={keysQueryStatus?.isFetching}
            onRetry={keysQueryStatus?.onRetry}
            loadingLabel="Loading secrets…"
            errorTitle="Could not load secrets"
            stateClassName="flex-1 min-w-0"
            fallbackContent={
              value.trim() !== '' ? (
                <TextInput
                  id={id}
                  type="text"
                  invalid={Boolean(error)}
                  aria-describedby={describedBy}
                  value={value}
                  onChange={(e) => onChange(e.target.value)}
                  placeholder="e.g. 00000000-0000-4000-8013-000000000001"
                  className="w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                />
              ) : undefined
            }
            invalid={Boolean(error)}
            aria-describedby={describedBy}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            className="flex-1 min-w-0 rounded-md px-2.5 py-1.5 text-sm"
          >
            <option value="">{noneLabel}</option>
            {allowedKeys.map((k) => (
              <option key={k.id} value={k.id}>
                {k.name} ({formatSecretPurposeLabel(k.purpose)} · v{k.version})
              </option>
            ))}
            {hasDisallowedSelectedKey && selectedKey && (
              <option value={selectedKey.id}>
                ⚠ {selectedKey.name} ({formatSecretPurposeLabel(selectedKey.purpose)} · v
                {selectedKey.version} —{' '}
                {allowedPurposes.includes('ssh_tunnel_credential')
                  ? 'not allowed for SSH tunnels'
                  : 'not allowed for connectors'}
                )
              </option>
            )}
            {hasUnknownSelectedKey && <option value={value}>{value}</option>}
          </QueryBackedSelect>
          {onCreateSecret && (
            <OutlinedButton
              disabled={!canManageKeys}
              onClick={onCreateSecret}
              title={
                canManageKeys
                  ? 'Create a new envelope-encrypted secret'
                  : 'Ask an Admin to create a new secret'
              }
              className="shrink-0 whitespace-nowrap"
            >
              + New Secret
            </OutlinedButton>
          )}
        </div>
        <FieldError id={errorId} error={error} />
        {clearedSecretNotice && (
          <div
            role="status"
            className="mt-1.5 flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-2 text-xs text-amber-900"
          >
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" aria-hidden="true" />
            <span>{clearedSecretNotice}</span>
          </div>
        )}
        {hasDisallowedSelectedKey && selectedKey ? (
          <p
            id={hintId}
            role="alert"
            className="mt-1.5 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-medium text-amber-800"
          >
            Selected key <span className="font-mono">{selectedKey.name}</span> has purpose{' '}
            <span className="font-medium">{formatSecretPurposeLabel(selectedKey.purpose)}</span> and
            cannot be used as{' '}
            {allowedPurposes.includes('ssh_tunnel_credential')
              ? 'an SSH tunnel credential. Select an SSH tunnel credential key.'
              : allowedPurposes.includes('backup_cert')
                ? 'a connector credential. Select a Connection credential or Backup / TDE certificate key.'
                : 'a connector credential. Select a Connection credential key.'}
          </p>
        ) : (
          <p
            id={hintId}
            className="mt-1.5 rounded-md border border-amber-200/80 bg-amber-50 px-2.5 py-1 text-[11px] text-amber-800"
          >
            {hintText ?? (
              <>
                Credentials are envelope-encrypted via Keys &amp; Secrets or{' '}
                <code className="font-mono">/api/keys</code>. Only connector credential keys can be
                attached, and an Admin can create new credentials.
              </>
            )}
          </p>
        )}
      </div>
    );
  }

  return (
    <div data-guide-section="permissions">
      <FormField id={id} label={fallbackLabel} error={error} hint={hint}>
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
    </div>
  );
}

function SshTunnelSection({
  idPrefix,
  value,
  onChange,
  fieldErrors = {},
  isBastionLocked = false,
  canReadKeys,
  canManageKeys,
  keys,
  keysQueryStatus,
  onCreateSshTunnelSecret,
}: {
  idPrefix: string;
  value: SshTunnelFormFields;
  onChange: (patch: Partial<SshTunnelFormFields>) => void;
  fieldErrors?: Partial<Record<SshTunnelFieldKey, string>>;
  isBastionLocked?: boolean;
  canReadKeys: boolean;
  canManageKeys: boolean;
  keys: readonly SecretRef[];
  keysQueryStatus?: PickerQueryStatus;
  onCreateSshTunnelSecret?: () => void;
}) {
  const isEnabled = value.sshTunnelMethod !== 'none';
  const scanHost = value.sshTunnelHost.trim() || '<host>';
  const scanPort = value.sshTunnelPort.trim() || '22';
  const sshKeyscanCommand = `ssh-keyscan -p ${scanPort} ${scanHost} | ssh-keygen -lf -`;
  const announce = useLiveAnnounce();
  const { status: copyCommandStatus, copy: copyKeyscanCommand } = useCopyFeedback({
    allowExecCommandFallback: true,
    resetStatusOnTimeout: true,
    onSuccess: () => announce('Copied ssh-keyscan command'),
    onError: () => announce('Failed to copy ssh-keyscan command'),
  });
  const isCopyFailed = copyCommandStatus === 'failed';
  const fingerprintHelperId = `${idPrefix}-ssh-tunnel-fingerprint-helper`;

  return (
    <div
      data-guide-section="ssh"
      className="rounded-lg border border-slate-200 bg-white/80 p-3.5 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <ShieldCheck className="h-3.5 w-3.5 text-indigo-600 shrink-0" aria-hidden="true" />
          <span className="text-xs font-semibold text-slate-800">SSH Tunnel</span>
        </div>
        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600">
          Bastion Routing
        </span>
      </div>

      <FormField id={`${idPrefix}-ssh-tunnel-method`} label="SSH Tunnel Method">
        {(controlProps) => (
          <LockedFieldControl locked={isBastionLocked}>
            <Select
              {...controlProps}
              disabled={isBastionLocked}
              value={value.sshTunnelMethod}
              onChange={(e) => onChange({ sshTunnelMethod: parseSshTunnelMethod(e.target.value) })}
              className={`w-full rounded-md px-2.5 py-1.5 text-sm ${
                isBastionLocked ? LOCKED_SELECT_CLASS : ''
              }`}
            >
              {SSH_TUNNEL_METHODS.map((method) => (
                <option key={method.value} value={method.value}>
                  {method.label}
                </option>
              ))}
            </Select>
          </LockedFieldControl>
        )}
      </FormField>

      {isEnabled && (
        <div className="space-y-3 pt-1">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <FormField
              id={`${idPrefix}-ssh-tunnel-host`}
              label="Tunnel Host"
              error={fieldErrors.sshTunnelHost}
            >
              {(controlProps) => (
                <LockedFieldControl locked={isBastionLocked}>
                  <TextInput
                    {...controlProps}
                    type="text"
                    required
                    disabled={isBastionLocked}
                    value={value.sshTunnelHost}
                    onChange={(e) => onChange({ sshTunnelHost: e.target.value })}
                    placeholder="bastion.prod.example.com"
                    className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                      isBastionLocked ? LOCKED_INPUT_CLASS : ''
                    }`}
                  />
                </LockedFieldControl>
              )}
            </FormField>
            <FormField
              id={`${idPrefix}-ssh-tunnel-port`}
              label="Tunnel Port"
              error={fieldErrors.sshTunnelPort}
            >
              {(controlProps) => (
                <LockedFieldControl locked={isBastionLocked}>
                  <TextInput
                    {...controlProps}
                    type="text"
                    inputMode="numeric"
                    disabled={isBastionLocked}
                    value={value.sshTunnelPort}
                    onChange={(e) => onChange({ sshTunnelPort: e.target.value })}
                    placeholder="22"
                    className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                      isBastionLocked ? LOCKED_INPUT_CLASS : ''
                    }`}
                  />
                </LockedFieldControl>
              )}
            </FormField>
            <FormField
              id={`${idPrefix}-ssh-tunnel-user`}
              label="Tunnel User"
              error={fieldErrors.sshTunnelUser}
            >
              {(controlProps) => (
                <LockedFieldControl locked={isBastionLocked}>
                  <TextInput
                    {...controlProps}
                    type="text"
                    required
                    disabled={isBastionLocked}
                    value={value.sshTunnelUser}
                    onChange={(e) => onChange({ sshTunnelUser: e.target.value })}
                    placeholder="unbak-tunnel"
                    className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                      isBastionLocked ? LOCKED_INPUT_CLASS : ''
                    }`}
                  />
                </LockedFieldControl>
              )}
            </FormField>
          </div>

          <div>
            <FormField
              id={`${idPrefix}-ssh-tunnel-fingerprint`}
              label="Host Key Fingerprint"
              error={fieldErrors.sshTunnelHostKeyFingerprint}
              extraDescribedBy={fingerprintHelperId}
            >
              {(controlProps) => (
                <LockedFieldControl locked={isBastionLocked}>
                  <TextInput
                    {...controlProps}
                    type="text"
                    required
                    disabled={isBastionLocked}
                    value={value.sshTunnelHostKeyFingerprint}
                    onChange={(e) => onChange({ sshTunnelHostKeyFingerprint: e.target.value })}
                    placeholder="SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU"
                    className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                      isBastionLocked ? LOCKED_INPUT_CLASS : ''
                    }`}
                  />
                </LockedFieldControl>
              )}
            </FormField>
            <div
              id={fingerprintHelperId}
              className="mt-1.5 flex items-center justify-between gap-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px] text-slate-600"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="text-slate-500">Fetch SHA256 fingerprint:</div>
                <code className="block font-mono text-slate-800 wrap-break-word">
                  {sshKeyscanCommand}
                </code>
              </div>
              <button
                type="button"
                onClick={() => void copyKeyscanCommand(sshKeyscanCommand)}
                aria-label={
                  copyCommandStatus === 'copied'
                    ? 'Copied ssh-keyscan command'
                    : isCopyFailed
                      ? 'Failed to copy ssh-keyscan command'
                      : 'Copy ssh-keyscan command'
                }
                className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium focus-ring-visible transition-colors ${
                  isCopyFailed
                    ? 'border-rose-400 bg-rose-50 text-rose-700 hover:bg-rose-100'
                    : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                {copyCommandStatus === 'copied' ? (
                  <Check className="h-3 w-3 text-emerald-700" aria-hidden="true" />
                ) : isCopyFailed ? (
                  <CircleExclamationPoint className="h-3 w-3 text-rose-700" aria-hidden="true" />
                ) : (
                  <Copy className="h-3 w-3 text-slate-500" aria-hidden="true" />
                )}
                <span>
                  {copyCommandStatus === 'copied'
                    ? 'Copied'
                    : isCopyFailed
                      ? 'Copy failed'
                      : 'Copy'}
                </span>
              </button>
            </div>
          </div>

          <SecretKeyField
            id={`${idPrefix}-ssh-tunnel-secret`}
            value={value.sshTunnelSecretId}
            onChange={(sshTunnelSecretId) => onChange({ sshTunnelSecretId })}
            error={fieldErrors.sshTunnelSecretId}
            canReadKeys={canReadKeys}
            canManageKeys={canManageKeys}
            keys={keys}
            keysQueryStatus={keysQueryStatus}
            allowedPurposes={['ssh_tunnel_credential']}
            onCreateSecret={onCreateSshTunnelSecret}
            label="SSH Tunnel Secret"
            fallbackLabel="SSH Tunnel Secret ID (UUID)"
            noneLabel="Select an SSH tunnel secret…"
            hintText="SSH private keys and bastion passwords are encrypted before storage and unwrapped only on worker nodes when opening the tunnel."
          />
        </div>
      )}
    </div>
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

function PostgresTlsPanel({
  idPrefix,
  sslMode,
  caCertificate,
  tlsClientSecretId,
  caCertificateError,
  tlsClientSecretIdError,
  canReadKeys,
  canManageKeys,
  keys,
  keysQueryStatus,
  onChangeCaCertificate,
  onChangeTlsClientSecretId,
  onCreateTlsSecret,
}: {
  idPrefix: string;
  sslMode: string;
  caCertificate: string;
  tlsClientSecretId: string;
  caCertificateError?: string;
  tlsClientSecretIdError?: string;
  canReadKeys: boolean;
  canManageKeys: boolean;
  keys: readonly SecretRef[];
  keysQueryStatus?: PickerQueryStatus;
  onChangeCaCertificate: (next: string) => void;
  onChangeTlsClientSecretId: (next: string) => void;
  onCreateTlsSecret?: () => void;
}) {
  const caId = `${idPrefix}-ca-certificate`;
  const caHintId = `${caId}-hint`;
  const caErrorId = `${caId}-error`;
  const tlsSecretId = `${idPrefix}-tls-client-secret`;
  const tlsSecretErrorId = `${tlsSecretId}-error`;
  const tlsSecretWarningId = `${tlsSecretId}-warning`;
  const isCaRequired = isPgVerifySslMode(sslMode);
  const caDescribedBy = [caHintId, caCertificateError ? caErrorId : null].filter(Boolean).join(' ');
  const tlsKeys = keys.filter((k) => k.purpose === 'tls_client_cert');
  const selectedTlsKey =
    tlsClientSecretId !== '' ? keys.find((k) => k.id === tlsClientSecretId) : undefined;
  const hasUnknownSelectedTlsKey = tlsClientSecretId !== '' && !selectedTlsKey;
  const hasDisallowedSelectedTlsKey = Boolean(
    selectedTlsKey && selectedTlsKey.purpose !== 'tls_client_cert',
  );
  const hasValidSelectedTlsKey = Boolean(
    selectedTlsKey && selectedTlsKey.purpose === 'tls_client_cert',
  );
  const selectedSecretLabel = selectedTlsKey?.name ?? (tlsClientSecretId.trim() || null);
  const [mtlsOpen, setMtlsOpen] = useState(() => tlsClientSecretId.trim().length > 0);
  const isMtlsOpen = mtlsOpen || Boolean(tlsClientSecretIdError) || hasDisallowedSelectedTlsKey;
  const showDisallowedWarning = hasDisallowedSelectedTlsKey && !tlsClientSecretIdError;
  const tlsSelectDescribedBy =
    [
      tlsClientSecretIdError ? tlsSecretErrorId : null,
      showDisallowedWarning ? tlsSecretWarningId : null,
    ]
      .filter(Boolean)
      .join(' ') || undefined;

  return (
    <div
      data-guide-section="tls"
      className="sm:col-span-2 rounded-lg border border-slate-200 bg-white p-3.5 space-y-3"
    >
      <div>
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={caId} className="block text-xs font-medium text-slate-700">
            CA Certificate (PEM)
          </label>
          <span className="rounded bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700">
            {isCaRequired ? `Required for ${sslMode}` : `Optional for ${sslMode}`}
          </span>
        </div>
        <TextArea
          id={caId}
          rows={4}
          required={isCaRequired}
          spellCheck={false}
          invalid={Boolean(caCertificateError)}
          aria-describedby={caDescribedBy}
          value={caCertificate}
          onChange={(e) => onChangeCaCertificate(e.target.value)}
          placeholder={'-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----'}
          className="mt-1.5 w-full rounded-md px-2.5 py-1.5 font-mono text-xs resize-y"
        />
        <p id={caHintId} className="mt-1 text-[11px] text-slate-500">
          {isCaRequired
            ? 'Paste one or more PEM-encoded CA certificates. Private keys are rejected.'
            : 'Leave blank to use WebPKI roots. Private keys are rejected.'}
        </p>
        <FieldError id={caErrorId} error={caCertificateError} />
      </div>

      <div className="border-t border-slate-200 pt-2.5">
        <button
          type="button"
          aria-expanded={isMtlsOpen}
          onClick={() => setMtlsOpen((prev) => !prev)}
          className="w-full flex items-center justify-between gap-2 text-left rounded-md py-1 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-indigo-600 focus-visible:outline-offset-2 transition-colors"
        >
          <div className="min-w-0">
            <div className="text-xs font-medium text-slate-800">
              Client authentication (mTLS, optional)
            </div>
            <div className="text-[11px] text-slate-500">
              Attach an envelope-encrypted client certificate secret
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {selectedSecretLabel && (
              <span
                title={selectedSecretLabel}
                className={`max-w-[180px] truncate rounded-full border px-2 py-0.5 font-mono text-[11px] font-medium ${
                  hasDisallowedSelectedTlsKey
                    ? 'border-amber-300 bg-amber-50 text-amber-800'
                    : 'border-slate-200 bg-slate-100 text-slate-700'
                }`}
              >
                {selectedSecretLabel}
              </span>
            )}
            {isMtlsOpen ? (
              <ChevronDown className="h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
            ) : (
              <ChevronRight className="h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
            )}
          </div>
        </button>

        {isMtlsOpen && (
          <div className="mt-2.5">
            {canReadKeys ? (
              <div>
                <label htmlFor={tlsSecretId} className="block text-xs font-medium text-slate-700">
                  TLS Client Certificate Secret
                </label>
                <div className="mt-1 flex items-start gap-2">
                  <QueryBackedSelect
                    id={tlsSecretId}
                    isLoading={keysQueryStatus?.isLoading}
                    error={keysQueryStatus?.error}
                    isFetching={keysQueryStatus?.isFetching}
                    onRetry={keysQueryStatus?.onRetry}
                    loadingLabel="Loading TLS certificate secrets…"
                    errorTitle="Could not load TLS certificate secrets"
                    stateClassName="flex-1 min-w-0"
                    fallbackContent={
                      tlsClientSecretId.trim() !== '' ? (
                        <TextInput
                          id={tlsSecretId}
                          type="text"
                          invalid={Boolean(tlsClientSecretIdError)}
                          aria-describedby={tlsSelectDescribedBy}
                          value={tlsClientSecretId}
                          onChange={(e) => onChangeTlsClientSecretId(e.target.value)}
                          placeholder="e.g. 00000000-0000-4000-8013-000000000002"
                          className="w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                        />
                      ) : undefined
                    }
                    invalid={Boolean(tlsClientSecretIdError)}
                    aria-describedby={tlsSelectDescribedBy}
                    value={tlsClientSecretId}
                    onChange={(e) => onChangeTlsClientSecretId(e.target.value)}
                    className="flex-1 min-w-0 rounded-md px-2.5 py-1.5 text-sm"
                  >
                    <option value="">None (server TLS only)</option>
                    {tlsKeys.map((k) => (
                      <option key={k.id} value={k.id}>
                        {k.name} ({formatSecretPurposeLabel(k.purpose)} · v{k.version})
                      </option>
                    ))}
                    {hasDisallowedSelectedTlsKey && selectedTlsKey && (
                      <option value={selectedTlsKey.id}>
                        ⚠ {selectedTlsKey.name} ({formatSecretPurposeLabel(selectedTlsKey.purpose)}{' '}
                        · v{selectedTlsKey.version} — not a TLS client certificate)
                      </option>
                    )}
                    {hasUnknownSelectedTlsKey && (
                      <option value={tlsClientSecretId}>{tlsClientSecretId}</option>
                    )}
                  </QueryBackedSelect>
                  {onCreateTlsSecret && (
                    <OutlinedButton
                      disabled={!canManageKeys}
                      onClick={onCreateTlsSecret}
                      title={
                        canManageKeys
                          ? 'Create a new envelope-encrypted mTLS client certificate secret'
                          : 'Ask an Admin to create a new mTLS secret'
                      }
                      className="shrink-0 whitespace-nowrap"
                    >
                      + New mTLS Secret
                    </OutlinedButton>
                  )}
                </div>
                <FieldError id={tlsSecretErrorId} error={tlsClientSecretIdError} />
                {showDisallowedWarning && selectedTlsKey && (
                  <p
                    id={tlsSecretWarningId}
                    role="alert"
                    className="mt-1.5 flex items-start gap-1.5 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-[11px] font-medium text-amber-800"
                  >
                    <TriangleExclamationPoint
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                      aria-hidden="true"
                    />
                    <span>
                      Selected key <span className="font-mono">{selectedTlsKey.name}</span> has
                      purpose{' '}
                      <span className="font-medium">
                        {formatSecretPurposeLabel(selectedTlsKey.purpose)}
                      </span>{' '}
                      and cannot be used for PostgreSQL mTLS. Select a TLS client certificate
                      secret.
                    </span>
                  </p>
                )}
                <div role="status" aria-live="polite" aria-atomic="true">
                  {hasValidSelectedTlsKey && !tlsClientSecretIdError && (
                    <p className="mt-1.5 flex items-center gap-1.5 text-[11px] font-medium text-emerald-700">
                      <CircleCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        Valid tls_client_cert secret — preserved on save for sslmode={sslMode}
                      </span>
                    </p>
                  )}
                </div>
              </div>
            ) : (
              <FormField
                id={tlsSecretId}
                label="TLS Client Certificate Secret ID (optional UUID)"
                error={tlsClientSecretIdError}
              >
                {(controlProps) => (
                  <TextInput
                    {...controlProps}
                    type="text"
                    value={tlsClientSecretId}
                    onChange={(e) => onChangeTlsClientSecretId(e.target.value)}
                    placeholder="e.g. 00000000-0000-4000-8013-000000000002"
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                  />
                )}
              </FormField>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function ConnectorTailFields(props: {
  idPrefix: string;
  targetKind: 'connection' | 'sink';
  showSshTunnel: boolean;
  isBastionLocked?: boolean;
  advancedJsonPlaceholder: string;
  value: SshTunnelFormFields & { kind: string; advancedJson: string; secretId: string };
  onPatch: (
    patch: Partial<SshTunnelFormFields & { advancedJson: string; secretId: string }>,
  ) => void;
  fieldErrors: Partial<Record<'advancedJson' | 'secretId' | SshTunnelFieldKey, string>>;
  clearedSecretNotice?: string | null;
  canReadKeys: boolean;
  canManageKeys: boolean;
  keys: readonly SecretRef[];
  keysQueryStatus?: PickerQueryStatus;
  onCreateSecret?: () => void;
  onCreateSshTunnelSecret?: () => void;
}) {
  const {
    idPrefix,
    targetKind,
    showSshTunnel,
    isBastionLocked = false,
    advancedJsonPlaceholder,
    value,
    onPatch,
    fieldErrors,
    clearedSecretNotice,
    onCreateSecret,
    onCreateSshTunnelSecret,
    ...keyAccess
  } = props;
  return (
    <>
      {showSshTunnel && (
        <SshTunnelSection
          {...keyAccess}
          idPrefix={idPrefix}
          value={value}
          onChange={onPatch}
          fieldErrors={fieldErrors}
          isBastionLocked={isBastionLocked}
          onCreateSshTunnelSecret={onCreateSshTunnelSecret}
        />
      )}
      <AdvancedJsonDisclosure
        id={`${idPrefix}-advanced-json`}
        value={value.advancedJson}
        onChange={(advancedJson) => onPatch({ advancedJson })}
        error={fieldErrors.advancedJson}
        placeholder={advancedJsonPlaceholder}
      />
      <SecretKeyField
        {...keyAccess}
        id={`${idPrefix}-secret`}
        value={value.secretId}
        onChange={(secretId) => onPatch({ secretId })}
        error={fieldErrors.secretId}
        clearedSecretNotice={clearedSecretNotice}
        allowedPurposes={allowedConnectorSecretPurposes(targetKind, value.kind)}
        onCreateSecret={onCreateSecret}
      />
    </>
  );
}

function UrlAliasConflictNotice({
  conflict,
  onSelectValue,
  returnFocusRef,
  disabled = false,
}: {
  conflict: UrlAliasConflict;
  onSelectValue: (nextValue: string) => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  disabled?: boolean;
}) {
  const armFocusRestore = useDismissFocusRestore({
    returnFocusRef,
    restoreOnUnmount: true,
  });

  const handleSelectValue = (nextValue: string) => {
    if (disabled) return;
    armFocusRestore();
    onSelectValue(nextValue);
  };

  return (
    <div
      role="status"
      className="mb-1.5 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-900 space-y-1.5"
    >
      <div className="flex items-start gap-1.5 font-medium">
        <TriangleExclamationPoint
          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
          aria-hidden="true"
        />
        <span>
          Saved config has conflicting <code className="font-mono">{conflict.canonicalKey}</code>{' '}
          and <code className="font-mono">{conflict.aliasKey}</code> values. Choose one or edit the
          field below before saving.
        </span>
      </div>
      <div className="flex flex-wrap gap-1.5 pl-5">
        <button
          type="button"
          disabled={disabled}
          onClick={() => handleSelectValue(conflict.canonicalValue)}
          className="rounded border border-amber-400/80 bg-white px-2 py-0.5 font-mono text-[11px] text-amber-950 hover:bg-amber-100 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          Use {conflict.canonicalKey}: {conflict.canonicalValue}
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => handleSelectValue(conflict.aliasValue)}
          className="rounded border border-amber-400/80 bg-white px-2 py-0.5 font-mono text-[11px] text-amber-950 hover:bg-amber-100 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          Use {conflict.aliasKey}: {conflict.aliasValue}
        </button>
      </div>
    </div>
  );
}

function useConnectorKindChange<
  TForm extends SshTunnelFormFields & {
    name: string;
    kind: string;
    secretId: string;
    advancedJson: string;
  },
>(opts: {
  targetKind: 'connection' | 'sink';
  value: TForm;
  onChange: (next: TForm) => void;
  isTargetLocked: boolean;
  keys: readonly SecretRef[];
  createEmptyForm: (kind: string) => TForm;
  kindOptions: readonly { readonly value: string; readonly label: string }[];
}) {
  const [clearedSecretNotice, setClearedSecretNotice] = useState<string | null>(null);
  const { targetKind, value, onChange, isTargetLocked, keys, createEmptyForm, kindOptions } = opts;

  const handleKindChange = (nextKind: string) => {
    if (isTargetLocked || nextKind === value.kind) return;
    const nextForm = createEmptyForm(nextKind);
    nextForm.name = value.name;
    const selectedKey =
      value.secretId.trim() !== '' ? keys.find((k) => k.id === value.secretId) : undefined;
    const allowed = allowedConnectorSecretPurposes(targetKind, nextKind);
    if (selectedKey && !allowed.includes(selectedKey.purpose)) {
      nextForm.secretId = '';
      const nextKindLabel = kindOptions.find((k) => k.value === nextKind)?.label ?? nextKind;
      const purposeLabel = formatSecretPurposeLabel(selectedKey.purpose);
      setClearedSecretNotice(
        `Previous ${purposeLabel} secret (${selectedKey.name}) was cleared because ${nextKindLabel} does not accept ${purposeLabel}.`,
      );
    } else {
      nextForm.secretId = value.secretId;
      setClearedSecretNotice(null);
    }
    onChange(nextForm);
  };

  const handleTailPatch = (
    patch: Partial<SshTunnelFormFields & { advancedJson: string; secretId: string }>,
  ) => {
    if ('secretId' in patch && patch.secretId) setClearedSecretNotice(null);
    onChange({ ...value, ...patch });
  };

  return {
    handleKindChange,
    handleTailPatch,
    clearedSecretNotice: value.secretId === '' ? clearedSecretNotice : null,
  };
}

function AzureAccountDetectionStatus({ account }: { account: string | null }) {
  return (
    <div role="status" aria-live="polite" aria-atomic="true">
      {account && (
        <p className="mt-1.5 text-xs text-emerald-700">
          Detected Azure storage account: <code className="font-mono font-semibold">{account}</code>{' '}
          (from URI authority).
        </p>
      )}
    </div>
  );
}

function AzureStorageAccountField(props: {
  idPrefix: string;
  azureAccount: string | null;
  value: ObjectStorageFormFields;
  onChange: (accountName: string) => void;
  error?: string;
  locked: boolean;
}) {
  return (
    <FormField
      id={`${props.idPrefix}-account-name`}
      label="Storage Account Name"
      error={props.error}
      hint="Optional when embedded in abfss:// URI; required for az:// without a custom endpoint."
    >
      {(controlProps) => (
        <LockedFieldControl locked={props.locked}>
          <TextInput
            {...controlProps}
            type="text"
            required={!props.value.endpointUrl.trim() && !props.azureAccount}
            disabled={props.locked}
            value={props.value.accountName}
            onChange={(e) => props.onChange(e.target.value)}
            placeholder={props.azureAccount ?? 'prodstorage01'}
            className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
              props.locked ? LOCKED_INPUT_CLASS : ''
            }`}
          />
        </LockedFieldControl>
      )}
    </FormField>
  );
}

function ObjectStorageEndpointField(props: {
  idPrefix: string;
  value: ObjectStorageFormFields;
  azureUri: AzureUriInfo;
  onChange: (endpointUrl: string) => void;
  error?: string;
  inputRef: RefObject<HTMLInputElement | null>;
  locked: boolean;
  className?: string;
}) {
  const placeholder = props.azureUri.isAzure
    ? `https://${
        props.azureUri.account || props.value.accountName.trim() || 'prodstorage01'
      }.blob.core.windows.net`
    : 'https://s3.synthetic.example';
  return (
    <div className={props.className}>
      {props.value.aliasConflicts?.endpointUrl && (
        <UrlAliasConflictNotice
          conflict={props.value.aliasConflicts.endpointUrl}
          returnFocusRef={props.inputRef}
          disabled={props.locked}
          onSelectValue={props.onChange}
        />
      )}
      <FormField
        id={`${props.idPrefix}-endpoint-url`}
        label="Endpoint URL (optional)"
        error={props.error}
      >
        {(controlProps) => (
          <LockedFieldControl locked={props.locked}>
            <TextInput
              {...controlProps}
              ref={props.inputRef}
              type="text"
              disabled={props.locked}
              value={props.value.endpointUrl}
              onChange={(e) => props.onChange(e.target.value)}
              placeholder={placeholder}
              className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                props.locked ? LOCKED_INPUT_CLASS : ''
              }`}
            />
          </LockedFieldControl>
        )}
      </FormField>
    </div>
  );
}

function ObjectStorageRegionField(props: {
  idPrefix: string;
  value: string;
  onChange: (region: string) => void;
  locked: boolean;
}) {
  return (
    <FormField id={`${props.idPrefix}-region`} label="Region (optional)">
      {(controlProps) => (
        <LockedFieldControl locked={props.locked}>
          <TextInput
            {...controlProps}
            type="text"
            disabled={props.locked}
            value={props.value}
            onChange={(e) => props.onChange(e.target.value)}
            placeholder="us-east-1"
            className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
              props.locked ? LOCKED_INPUT_CLASS : ''
            }`}
          />
        </LockedFieldControl>
      )}
    </FormField>
  );
}

export function ConnectionStructuredFields({
  mode = 'add',
  baselineSecrets,
  idPrefix,
  value,
  onChange,
  fieldErrors = {},
  onCreateTlsSecret,
  ...tailKeyProps
}: {
  mode?: 'add' | 'edit';
  baselineSecrets?: ConnectorSecretBaseline | null;
  idPrefix: string;
  value: ConnectionFormState;
  onChange: (next: ConnectionFormState) => void;
  fieldErrors?: ConnectionFieldErrors;
  canReadKeys: boolean;
  canManageKeys: boolean;
  keys: readonly SecretRef[];
  keysQueryStatus?: PickerQueryStatus;
  onCreateSecret?: () => void;
  onCreateSshTunnelSecret?: () => void;
  onCreateTlsSecret?: () => void;
}) {
  const endpointUrlInputRef = useRef<HTMLInputElement>(null);
  const { isTargetLocked, isBastionLocked } = computeConnectorSecretLocks({
    mode,
    canManageKeys: tailKeyProps.canManageKeys,
    baselineSecrets,
    secretId: value.secretId,
    sshTunnelSecretId: value.sshTunnelSecretId,
    tlsClientSecretId: value.tlsClientSecretId,
  });

  const { handleKindChange, handleTailPatch, clearedSecretNotice } = useConnectorKindChange({
    targetKind: 'connection',
    value,
    onChange,
    isTargetLocked,
    keys: tailKeyProps.keys,
    createEmptyForm: emptyConnectionForm,
    kindOptions: SOURCE_KINDS,
  });

  return (
    <div className="space-y-3">
      {isTargetLocked && <SecretTargetLockNotice />}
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
            <LockedFieldControl locked={isTargetLocked}>
              <Select
                {...controlProps}
                disabled={isTargetLocked}
                value={value.kind}
                onChange={(e) => handleKindChange(e.target.value)}
                className={`w-full rounded-md px-2.5 py-1.5 text-sm ${
                  isTargetLocked ? LOCKED_SELECT_CLASS : ''
                }`}
              >
                {SOURCE_KINDS.map((k) => (
                  <option key={k.value} value={k.value}>
                    {k.label}
                  </option>
                ))}
              </Select>
            </LockedFieldControl>
          )}
        </FormField>
      </div>

      {value.kind === 'mssql-bak' ? (
        (() => {
          const azureUri = parseAzureUri(value.uri);
          return (
            <div data-guide-section="network" className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="sm:col-span-2">
                <FormField
                  id={`${idPrefix}-uri`}
                  label="Backup URI"
                  error={fieldErrors.uri}
                  hint={
                    azureUri.account
                      ? undefined
                      : 'Enter a relative path (e.g. sample.bak) or a file:/// URI inside the configured backup directory. Cloud URIs and PostgreSQL discovery are not yet enabled on workers.'
                  }
                >
                  {(controlProps) => (
                    <LockedFieldControl locked={isTargetLocked}>
                      <TextInput
                        {...controlProps}
                        type="text"
                        required
                        disabled={isTargetLocked}
                        value={value.uri}
                        onChange={(e) => {
                          const nextUri = e.target.value;
                          onChange({
                            ...value,
                            uri: nextUri,
                            accountName: nextAccountNameForUriChange(
                              value.uri,
                              nextUri,
                              value.accountName,
                            ),
                          });
                        }}
                        placeholder="sample.bak or file:///var/lib/unbak/backups/sample.bak"
                        className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                          isTargetLocked ? LOCKED_INPUT_CLASS : ''
                        }`}
                      />
                    </LockedFieldControl>
                  )}
                </FormField>
                <AzureAccountDetectionStatus account={azureUri.account} />
              </div>
              {azureUri.isAzure && (
                <AzureStorageAccountField
                  idPrefix={idPrefix}
                  azureAccount={azureUri.account}
                  value={value}
                  onChange={(accountName) => onChange({ ...value, accountName })}
                  error={fieldErrors.accountName}
                  locked={isTargetLocked}
                />
              )}
              {!azureUri.isAzure && (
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
              )}
              <ObjectStorageEndpointField
                idPrefix={idPrefix}
                value={value}
                azureUri={azureUri}
                onChange={(endpointUrl) =>
                  onChange({
                    ...value,
                    endpointUrl,
                    aliasConflicts: clearAliasConflict(value.aliasConflicts, 'endpointUrl'),
                  })
                }
                error={fieldErrors.endpointUrl}
                inputRef={endpointUrlInputRef}
                locked={isTargetLocked}
              />
              {azureUri.isAzure ? (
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
              ) : (
                <ObjectStorageRegionField
                  idPrefix={idPrefix}
                  value={value.region}
                  onChange={(region) => onChange({ ...value, region })}
                  locked={isTargetLocked}
                />
              )}
            </div>
          );
        })()
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <FormField id={`${idPrefix}-host`} label="Host" error={fieldErrors.host}>
            {(controlProps) => (
              <LockedFieldControl locked={isTargetLocked}>
                <TextInput
                  {...controlProps}
                  type="text"
                  required
                  disabled={isTargetLocked}
                  value={value.host}
                  onChange={(e) => onChange({ ...value, host: e.target.value })}
                  placeholder="pg.synthetic.example"
                  className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                    isTargetLocked ? LOCKED_INPUT_CLASS : ''
                  }`}
                />
              </LockedFieldControl>
            )}
          </FormField>
          <FormField id={`${idPrefix}-port`} label="Port" error={fieldErrors.port}>
            {(controlProps) => (
              <LockedFieldControl locked={isTargetLocked}>
                <TextInput
                  {...controlProps}
                  type="text"
                  inputMode="numeric"
                  disabled={isTargetLocked}
                  value={value.port}
                  onChange={(e) => onChange({ ...value, port: e.target.value })}
                  placeholder="5432"
                  className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                    isTargetLocked ? LOCKED_INPUT_CLASS : ''
                  }`}
                />
              </LockedFieldControl>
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
          <div data-guide-section="tls">
            <FormField id={`${idPrefix}-sslmode`} label="SSL Mode">
              {(controlProps) => (
                <LockedFieldControl locked={isTargetLocked}>
                  <Select
                    {...controlProps}
                    disabled={isTargetLocked}
                    value={value.sslMode}
                    onChange={(e) => onChange({ ...value, sslMode: e.target.value })}
                    className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                      isTargetLocked ? LOCKED_SELECT_CLASS : ''
                    }`}
                  >
                    {PG_SSL_MODES.map((sslModeOption) => (
                      <option key={sslModeOption} value={sslModeOption}>
                        {sslModeOption}
                      </option>
                    ))}
                  </Select>
                </LockedFieldControl>
              )}
            </FormField>
          </div>
          {isPgTlsEnabledSslMode(value.sslMode) ? (
            <PostgresTlsPanel
              idPrefix={idPrefix}
              sslMode={value.sslMode || PG_SSL_MODES[0]}
              caCertificate={value.caCertificate}
              tlsClientSecretId={value.tlsClientSecretId}
              caCertificateError={fieldErrors.caCertificate}
              tlsClientSecretIdError={fieldErrors.tlsClientSecretId}
              canReadKeys={tailKeyProps.canReadKeys}
              canManageKeys={tailKeyProps.canManageKeys}
              keys={tailKeyProps.keys}
              keysQueryStatus={tailKeyProps.keysQueryStatus}
              onChangeCaCertificate={(caCertificate) => onChange({ ...value, caCertificate })}
              onChangeTlsClientSecretId={(tlsClientSecretId) =>
                onChange({ ...value, tlsClientSecretId })
              }
              onCreateTlsSecret={onCreateTlsSecret}
            />
          ) : (
            (value.caCertificate.trim().length > 0 ||
              value.tlsClientSecretId.trim().length > 0) && (
              <div
                role="alert"
                className="sm:col-span-2 flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900"
              >
                <TriangleExclamationPoint
                  className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
                  aria-hidden="true"
                />
                <span>
                  TLS is disabled (<code className="font-mono">sslmode=disable</code>). Saving with{' '}
                  <code className="font-mono">disable</code> will omit the configured{' '}
                  {[
                    value.caCertificate.trim().length > 0 ? 'CA certificate' : null,
                    value.tlsClientSecretId.trim().length > 0
                      ? 'mTLS client certificate secret'
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' and ')}{' '}
                  from this connection. Switch back to another SSL mode to keep TLS credentials.
                </span>
              </div>
            )
          )}
          <div className="sm:col-span-2 rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-xs font-semibold text-slate-800">
                  Logical Replication (WAL CDC)
                </p>
                <p className="text-[11px] text-slate-500">
                  Optional <code className="font-mono">pgoutput</code> slot and publication for
                  change data capture. Verified live during Test Connection (
                  <code className="font-mono">wal_level = logical</code>,{' '}
                  <code className="font-mono">REPLICATION</code> privilege, publication).
                </p>
              </div>
              {value.replicationSlot.trim() && value.publicationName.trim() && (
                <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
                  WAL CDC configured
                </span>
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <FormField
                id={`${idPrefix}-replication-slot`}
                label="Replication slot"
                error={fieldErrors.replicationSlot}
                hint="Lowercase [a-z0-9_], max 63 chars."
              >
                {(controlProps) => (
                  <TextInput
                    {...controlProps}
                    type="text"
                    value={value.replicationSlot}
                    onChange={(e) => onChange({ ...value, replicationSlot: e.target.value })}
                    placeholder="unbak_orders_slot"
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
                  />
                )}
              </FormField>
              <FormField
                id={`${idPrefix}-publication-name`}
                label="Publication name"
                error={fieldErrors.publicationName}
                hint="Existing CREATE PUBLICATION name."
              >
                {(controlProps) => (
                  <TextInput
                    {...controlProps}
                    type="text"
                    value={value.publicationName}
                    onChange={(e) => onChange({ ...value, publicationName: e.target.value })}
                    placeholder="unbak_pub"
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
                  />
                )}
              </FormField>
              <FormField
                id={`${idPrefix}-initial-snapshot-mode`}
                label="Initial snapshot mode"
                error={fieldErrors.initialSnapshotMode}
              >
                {(controlProps) => (
                  <Select
                    {...controlProps}
                    value={value.initialSnapshotMode || 'initial'}
                    onChange={(e) => onChange({ ...value, initialSnapshotMode: e.target.value })}
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
                  >
                    <option value="initial">Initial (consistent COPY once)</option>
                    <option value="never">Never (WAL stream only)</option>
                    <option value="always">Always (re-snapshot every run)</option>
                  </Select>
                )}
              </FormField>
            </div>
          </div>
          <p className="sm:col-span-2 text-[11px] text-slate-500">
            Note: unbak-worker currently discovers local .bak files only. PostgreSQL sources can be
            registered and tested, but live PostgreSQL snapshot discovery is not yet enabled on
            workers.
          </p>
        </div>
      )}

      <ConnectorTailFields
        {...tailKeyProps}
        idPrefix={idPrefix}
        targetKind="connection"
        showSshTunnel={value.kind === 'postgres'}
        isBastionLocked={isBastionLocked}
        advancedJsonPlaceholder='{"connect_timeout_secs": 15}'
        value={value}
        onPatch={handleTailPatch}
        fieldErrors={fieldErrors}
        clearedSecretNotice={clearedSecretNotice}
      />
    </div>
  );
}

export function SinkStructuredFields({
  mode = 'add',
  baselineSecrets,
  idPrefix,
  value,
  onChange,
  fieldErrors = {},
  ...tailKeyProps
}: {
  mode?: 'add' | 'edit';
  baselineSecrets?: ConnectorSecretBaseline | null;
  idPrefix: string;
  value: SinkFormState;
  onChange: (next: SinkFormState) => void;
  fieldErrors?: SinkFieldErrors;
  canReadKeys: boolean;
  canManageKeys: boolean;
  keys: readonly SecretRef[];
  keysQueryStatus?: PickerQueryStatus;
  onCreateSecret?: () => void;
  onCreateSshTunnelSecret?: () => void;
}) {
  const clickhouseEndpointInputRef = useRef<HTMLInputElement>(null);
  const icebergCatalogUriInputRef = useRef<HTMLInputElement>(null);
  const icebergEndpointUrlInputRef = useRef<HTMLInputElement>(null);
  const { isTargetLocked, isBastionLocked } = computeConnectorSecretLocks({
    mode,
    canManageKeys: tailKeyProps.canManageKeys,
    baselineSecrets,
    secretId: value.secretId,
    sshTunnelSecretId: value.sshTunnelSecretId,
  });

  const { handleKindChange, handleTailPatch, clearedSecretNotice } = useConnectorKindChange({
    targetKind: 'sink',
    value,
    onChange,
    isTargetLocked,
    keys: tailKeyProps.keys,
    createEmptyForm: emptySinkForm,
    kindOptions: SINK_KINDS,
  });

  return (
    <div className="space-y-3">
      {isTargetLocked && <SecretTargetLockNotice />}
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
            <LockedFieldControl locked={isTargetLocked}>
              <Select
                {...controlProps}
                disabled={isTargetLocked}
                value={value.kind}
                onChange={(e) => handleKindChange(e.target.value)}
                className={`w-full rounded-md px-2.5 py-1.5 text-sm ${
                  isTargetLocked ? LOCKED_SELECT_CLASS : ''
                }`}
              >
                {SINK_KINDS.map((k) => (
                  <option key={k.value} value={k.value}>
                    {k.label}
                  </option>
                ))}
              </Select>
            </LockedFieldControl>
          )}
        </FormField>
      </div>

      {value.kind === 'clickhouse' ? (
        <div data-guide-section="prerequisites" className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            {value.aliasConflicts?.endpoint && (
              <UrlAliasConflictNotice
                conflict={value.aliasConflicts.endpoint}
                returnFocusRef={clickhouseEndpointInputRef}
                disabled={isTargetLocked}
                onSelectValue={(endpoint) =>
                  onChange({
                    ...value,
                    endpoint,
                    aliasConflicts: clearAliasConflict(value.aliasConflicts, 'endpoint'),
                  })
                }
              />
            )}
            <FormField
              id={`${idPrefix}-endpoint`}
              label="Endpoint URL"
              error={fieldErrors.endpoint}
            >
              {(controlProps) => (
                <LockedFieldControl locked={isTargetLocked}>
                  <TextInput
                    {...controlProps}
                    ref={clickhouseEndpointInputRef}
                    type="text"
                    required
                    disabled={isTargetLocked}
                    value={value.endpoint}
                    onChange={(e) =>
                      onChange({
                        ...value,
                        endpoint: e.target.value,
                        aliasConflicts: clearAliasConflict(value.aliasConflicts, 'endpoint'),
                      })
                    }
                    placeholder="http://clickhouse.synthetic.example:8123"
                    className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                      isTargetLocked ? LOCKED_INPUT_CLASS : ''
                    }`}
                  />
                </LockedFieldControl>
              )}
            </FormField>
          </div>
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
        (() => {
          const azureUri = parseAzureUri(value.objectStoreUrl);
          const isS3 = S3_SCHEME_RE.test(value.objectStoreUrl.trim());
          return (
            <div data-guide-section="network" className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="sm:col-span-2">
                <FormField
                  id={`${idPrefix}-object-store-url`}
                  label="Object Store URL"
                  error={fieldErrors.objectStoreUrl}
                >
                  {(controlProps) => (
                    <LockedFieldControl locked={isTargetLocked}>
                      <TextInput
                        {...controlProps}
                        type="text"
                        required
                        disabled={isTargetLocked}
                        value={value.objectStoreUrl}
                        onChange={(e) => {
                          const nextUrl = e.target.value;
                          onChange({
                            ...value,
                            objectStoreUrl: nextUrl,
                            accountName: nextAccountNameForUriChange(
                              value.objectStoreUrl,
                              nextUrl,
                              value.accountName,
                            ),
                          });
                        }}
                        placeholder="s3://synthetic-warehouse/iceberg/"
                        className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                          isTargetLocked ? LOCKED_INPUT_CLASS : ''
                        }`}
                      />
                    </LockedFieldControl>
                  )}
                </FormField>
                <AzureAccountDetectionStatus account={azureUri.account} />
              </div>
              <FormField
                id={`${idPrefix}-namespace`}
                label="Namespace"
                error={fieldErrors.namespace}
              >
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
              <div>
                {value.aliasConflicts?.catalogUri && (
                  <UrlAliasConflictNotice
                    conflict={value.aliasConflicts.catalogUri}
                    returnFocusRef={icebergCatalogUriInputRef}
                    disabled={isTargetLocked}
                    onSelectValue={(catalogUri) =>
                      onChange({
                        ...value,
                        catalogUri,
                        aliasConflicts: clearAliasConflict(value.aliasConflicts, 'catalogUri'),
                      })
                    }
                  />
                )}
                <FormField
                  id={`${idPrefix}-catalog-uri`}
                  label="Catalog URI (optional)"
                  error={fieldErrors.catalogUri}
                >
                  {(controlProps) => (
                    <LockedFieldControl locked={isTargetLocked}>
                      <TextInput
                        {...controlProps}
                        ref={icebergCatalogUriInputRef}
                        type="text"
                        disabled={isTargetLocked}
                        value={value.catalogUri}
                        onChange={(e) =>
                          onChange({
                            ...value,
                            catalogUri: e.target.value,
                            aliasConflicts: clearAliasConflict(value.aliasConflicts, 'catalogUri'),
                          })
                        }
                        placeholder="https://catalog.synthetic.example"
                        className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                          isTargetLocked ? LOCKED_INPUT_CLASS : ''
                        }`}
                      />
                    </LockedFieldControl>
                  )}
                </FormField>
              </div>
              {azureUri.isAzure && (
                <AzureStorageAccountField
                  idPrefix={idPrefix}
                  azureAccount={azureUri.account}
                  value={value}
                  onChange={(accountName) => onChange({ ...value, accountName })}
                  error={fieldErrors.accountName}
                  locked={isTargetLocked}
                />
              )}
              <ObjectStorageEndpointField
                idPrefix={idPrefix}
                value={value}
                azureUri={azureUri}
                onChange={(endpointUrl) =>
                  onChange({
                    ...value,
                    endpointUrl,
                    aliasConflicts: clearAliasConflict(value.aliasConflicts, 'endpointUrl'),
                  })
                }
                error={fieldErrors.endpointUrl}
                inputRef={icebergEndpointUrlInputRef}
                locked={isTargetLocked}
                className={azureUri.isAzure || isS3 ? undefined : 'sm:col-span-2'}
              />
              {isS3 && (
                <ObjectStorageRegionField
                  idPrefix={idPrefix}
                  value={value.region}
                  onChange={(region) => onChange({ ...value, region })}
                  locked={isTargetLocked}
                />
              )}
            </div>
          );
        })()
      )}

      <ConnectorTailFields
        {...tailKeyProps}
        idPrefix={idPrefix}
        targetKind="sink"
        showSshTunnel={value.kind === 'clickhouse'}
        isBastionLocked={isBastionLocked}
        advancedJsonPlaceholder='{"retries": 3}'
        value={value}
        onPatch={handleTailPatch}
        fieldErrors={fieldErrors}
        clearedSecretNotice={clearedSecretNotice}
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

type ProbePollIssue =
  | { kind: 'not_found'; statusLabel: string; message: string }
  | { kind: 'forbidden'; statusLabel: string; message: string }
  | { kind: 'network'; statusLabel: string; message: string }
  | { kind: 'server'; statusLabel: string; message: string }
  | { kind: 'client'; statusLabel: string; message: string }
  | { kind: 'timeout'; statusLabel: string; message: string };

function classifyProbePollIssue({
  isError,
  error,
  isTimedOut,
}: {
  isError: boolean;
  error: unknown;
  isTimedOut: boolean;
}): ProbePollIssue | null {
  if (isError) {
    if (error instanceof ApiClientError) {
      if (error.status === 404) {
        return {
          kind: 'not_found',
          statusLabel: 'Status check failed',
          message:
            'Could not refresh probe status. The verification job expired or the server restarted, so automatic checks stopped.',
        };
      }
      if (error.status === 403 || error.status === 401) {
        return {
          kind: 'forbidden',
          statusLabel: 'Status check failed',
          message:
            'Permission is required to check verification status, so automatic checks stopped. Ask an administrator to restore connection management access before retrying.',
        };
      }
      if (error.status === 0) {
        return {
          kind: 'network',
          statusLabel: 'Status check failed',
          message:
            'Could not reach the server to refresh probe status after multiple attempts, so automatic checks stopped. Check your network connection and retry.',
        };
      }
      if (error.status === 429 || error.status >= 500) {
        return {
          kind: 'server',
          statusLabel: 'Status check failed',
          message:
            'The server could not return probe status after multiple attempts, so automatic checks stopped. Retry the status check or re-run the connection test.',
        };
      }
      return {
        kind: 'client',
        statusLabel: 'Status check failed',
        message:
          'Could not refresh probe status, so automatic checks stopped. Re-run the connection test to start a fresh check.',
      };
    }
    return {
      kind: 'network',
      statusLabel: 'Status check failed',
      message:
        'Could not reach the server to refresh probe status after multiple attempts, so automatic checks stopped. Check your network connection and retry.',
    };
  }
  if (isTimedOut) {
    return {
      kind: 'timeout',
      statusLabel: 'Status check timed out',
      message:
        'Automatic status checks stopped after waiting for a worker to finish. Retry the status check or re-run the connection test.',
    };
  }
  return null;
}

function buildPausedWorkerSteps(
  initial: ConnectionTestResponse,
  probeJob: ProbeJob | undefined,
): DisplayProbeStep[] {
  if (probeJob && probeJob.steps.length > 0) {
    const baseSteps: DisplayProbeStep[] = [...probeJob.steps];
    const hasTls = baseSteps.some((step) => step.name === 'TLS & Credentials');
    if (!hasTls) {
      baseSteps.push({
        name: 'TLS & Credentials',
        status: 'warning',
        message: 'Last known state before status check stopped',
      });
    }
    const hasStage2 = baseSteps.some((step) => WORKER_STAGE2_NAMES.has(step.name));
    if (!hasStage2) {
      const stage2Name =
        probeJob.target_kind === 'sink' ||
        initial.steps.some((step) => step.name === 'Write Access')
          ? 'Write Access'
          : 'Read Access';
      baseSteps.push({
        name: stage2Name,
        status: 'skipped',
        message: 'Waiting for verification',
      });
    }
    return baseSteps;
  }
  return initial.steps;
}

function resolveProbeDisplay(
  initial: ConnectionTestResponse,
  probeJob: ProbeJob | undefined,
  pollIssue: ProbePollIssue | null = null,
): {
  effective: ConnectionTestResponse;
  displaySteps: DisplayProbeStep[];
  isRunningOnWorker: boolean;
  isQueuedForWorker: boolean;
  activeWorkerId: string | null;
  pollIssue: ProbePollIssue | null;
} {
  if (probeJob?.status === 'completed') {
    if (probeJob.result) {
      return {
        effective: probeJob.result,
        displaySteps: probeJob.result.steps,
        isRunningOnWorker: false,
        isQueuedForWorker: false,
        activeWorkerId: probeJob.result.worker_id ?? probeJob.lease_owner ?? null,
        pollIssue: null,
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
      pollIssue: null,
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
        pollIssue: null,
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
      pollIssue: null,
    };
  }

  const activeWorkerId = probeJob?.lease_owner ?? initial.worker_id ?? null;

  if (pollIssue) {
    return {
      effective: {
        ...initial,
        ok: false,
        worker_id: activeWorkerId,
      },
      displaySteps: buildPausedWorkerSteps(initial, probeJob),
      isRunningOnWorker: false,
      isQueuedForWorker: false,
      activeWorkerId,
      pollIssue,
    };
  }

  const inFlight = isProbeStillInFlight(initial);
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
    const expectsSshTunnel = initial.steps.some((step) => step.name === 'SSH Tunnel');
    const hasSshTunnel = baseSteps.some((step) => step.name === 'SSH Tunnel');
    if (expectsSshTunnel && !hasSshTunnel) {
      displaySteps.push({
        name: 'SSH Tunnel',
        status: 'running',
        message: activeWorkerId
          ? `Worker ${activeWorkerId} is establishing the SSH bastion tunnel...`
          : 'Worker is establishing the SSH bastion tunnel...',
      });
    }
    const hasTls = baseSteps.some((step) => step.name === 'TLS & Credentials');
    if (!hasTls) {
      if (expectsSshTunnel && !hasSshTunnel) {
        displaySteps.push({
          name: 'TLS & Credentials',
          status: 'skipped',
          message: 'Waiting for SSH Tunnel',
        });
      } else {
        displaySteps.push({
          name: 'TLS & Credentials',
          status: 'running',
          message: activeWorkerId
            ? `Worker ${activeWorkerId} is verifying TLS handshake and credentials...`
            : 'Worker is verifying TLS handshake and credentials...',
        });
      }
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
      pollIssue: null,
    };
  }

  return {
    effective: initial,
    displaySteps: initial.steps,
    isRunningOnWorker: false,
    isQueuedForWorker: inFlight && !activeWorkerId,
    activeWorkerId,
    pollIssue: null,
  };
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
  const announce = useLiveAnnounce();
  const lastAnnouncedStatusKeyRef = useRef<string | null>(null);
  const armFocusRestore = useDismissFocusRestore({
    returnFocusRef,
    restoreOnUnmount: true,
  });

  const handleDismiss = () => {
    armFocusRestore();
    onDismiss?.();
  };

  const pollJobId = !retrying && isProbeStillInFlight(result) ? (result.job_id ?? null) : null;
  const probeJobQuery = useProbeJob(pollJobId);
  const rawPollIssue = pollJobId
    ? classifyProbePollIssue({
        isError: probeJobQuery.isError,
        error: probeJobQuery.error,
        isTimedOut: probeJobQuery.isTimedOut,
      })
    : null;
  const {
    effective,
    displaySteps,
    isRunningOnWorker,
    isQueuedForWorker,
    activeWorkerId,
    pollIssue,
  } = resolveProbeDisplay(result, probeJobQuery.data, rawPollIssue);

  const isVerifiedPass = effective.ok && effective.status === 'pass';
  const isPartial = !isVerifiedPass && effective.status === 'warning';
  const isFatal = !pollIssue && !isVerifiedPass && !isPartial;
  const isCheckingAgain = Boolean(pollIssue && probeJobQuery.isRechecking);

  const effectiveStatusKey = pollIssue
    ? 'poll-issue'
    : isVerifiedPass
      ? 'pass'
      : isRunningOnWorker
        ? 'running'
        : isQueuedForWorker
          ? 'queued'
          : isPartial
            ? 'partial'
            : 'fatal';

  const politeAnnouncement =
    effectiveStatusKey === 'pass'
      ? 'Verification passed.'
      : effectiveStatusKey === 'running'
        ? activeWorkerId
          ? `Partial check: running on worker ${activeWorkerId}.`
          : 'Partial check: running on worker.'
        : effectiveStatusKey === 'queued'
          ? 'Partial check: queued for worker.'
          : effectiveStatusKey === 'partial'
            ? 'Partial check.'
            : null;

  useEffect(() => {
    if (lastAnnouncedStatusKeyRef.current === effectiveStatusKey) return;
    lastAnnouncedStatusKeyRef.current = effectiveStatusKey;
    if (politeAnnouncement) {
      announce(politeAnnouncement);
    }
  }, [announce, effectiveStatusKey, politeAnnouncement]);

  const fatalSummary = isFatal
    ? (() => {
        const fatalSteps = displaySteps.filter((step) => step.status === 'fatal');
        return fatalSteps.length > 0
          ? `Verification failed: ${fatalSteps.map((step) => `${step.name} — ${step.message}`).join('; ')}`
          : 'Verification failed.';
      })()
    : '';

  const statusLabel = pollIssue
    ? pollIssue.statusLabel
    : isVerifiedPass
      ? 'Verification passed'
      : isRunningOnWorker
        ? 'Partial check · Running on worker'
        : isPartial
          ? 'Partial check'
          : 'Verification failed';

  const pillClass = pollIssue
    ? 'border-rose-200 bg-rose-50 text-rose-700'
    : isVerifiedPass
      ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
      : isPartial
        ? 'border-amber-200 bg-amber-50 text-amber-800'
        : 'border-rose-200 bg-rose-50 text-rose-700';

  return (
    <section
      aria-labelledby={headingId}
      data-testid="test-result-box"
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
                <LoaderCircle className="h-3 w-3 animate-spin text-indigo-600" aria-hidden="true" />
              )}
              {activeWorkerId}
            </span>
          ) : isQueuedForWorker ? (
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
            onClick={handleDismiss}
            aria-label="Dismiss test result"
            className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>

      {pollIssue ? (
        <div className="px-3.5 pt-3">
          <div
            role="alert"
            data-testid="test-result-alert"
            className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
          >
            <TriangleExclamationPoint
              className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600"
              aria-hidden="true"
            />
            <p className="min-w-0">
              <span className="sr-only">{pollIssue.statusLabel}: </span>
              {pollIssue.message}
            </p>
          </div>
        </div>
      ) : isFatal ? (
        <div role="alert" data-testid="test-result-alert" className="sr-only">
          {fatalSummary}
        </div>
      ) : null}

      <ul className="space-y-2.5 px-3.5 py-3">
        {displaySteps.map((step, idx) => (
          <li
            key={`${step.name}-${idx}`}
            className="flex items-start justify-between gap-3 text-xs"
          >
            <div className="flex items-start gap-2.5 min-w-0">
              <StepStatusIndicator status={step.status} visualClassName="mt-0.5" suffix=" " />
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
            <ActionButton
              tone="outlined"
              onClick={onSaveWithoutLiveVerification}
              disabled={retrying}
              pending={savingWithoutLiveVerification}
              pendingLabel="Saving…"
              size="sm"
            >
              Save without live verification
            </ActionButton>
          )}
          {pollIssue ? (
            <>
              {pollJobId && (
                <ActionButton
                  tone="outlined"
                  onClick={() => void probeJobQuery.refetch()}
                  disabled={retrying}
                  pending={isCheckingAgain}
                  pendingLabel="Checking…"
                  size="sm"
                  className="text-slate-800"
                >
                  Retry check
                </ActionButton>
              )}
              {onRetry && (
                <ActionButton
                  tone="primary"
                  onClick={onRetry}
                  disabled={isCheckingAgain}
                  pending={retrying}
                  pendingLabel="Re-running…"
                  size="sm"
                >
                  Re-run connection test
                </ActionButton>
              )}
            </>
          ) : (
            onRetry && (
              <ActionButton
                tone="outlined"
                onClick={onRetry}
                pending={retrying}
                size="sm"
                className="text-slate-800"
              >
                Retry on Worker
              </ActionButton>
            )
          )}
        </div>
      </div>
    </section>
  );
}
