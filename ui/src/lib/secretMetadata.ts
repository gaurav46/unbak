import type { SecretRef, SecretStorageBackend, SecretUsageRef } from '../api/types';

export interface SecretPurposeMetadata {
  readonly value: string;
  readonly label: string;
  readonly createLabel: string;
  readonly badgeClass: string;
  readonly serverGenerated: boolean;
  readonly creatable: boolean;
  readonly unusedImpact: string;
  readonly activeImpact: string;
}

const DEFAULT_BADGE_CLASS = 'bg-slate-100 text-slate-700 border-slate-200';

const DEFAULT_UNUSED_IMPACT = 'Not currently referenced by any active resource.';
const DEFAULT_ACTIVE_IMPACT =
  'Saving a new secret value updates dependent resources on subsequent operations without recreating them.';

export const CREATABLE_SECRET_PURPOSES = [
  {
    value: 'tokenization',
    label: 'Tokenization key',
    createLabel: 'Tokenization key (server-generated 256-bit)',
    badgeClass: 'bg-indigo-50 text-indigo-800 border-indigo-200',
    serverGenerated: true,
    creatable: true,
    unusedImpact: 'Not currently referenced by any policy.',
    activeImpact:
      'Renaming updates the logical label only; server-generated key material and dependent policies remain unchanged.',
  },
  {
    value: 'date_shift',
    label: 'Date-shift key',
    createLabel: 'Date-shift key (server-generated 256-bit)',
    badgeClass: 'bg-sky-50 text-sky-800 border-sky-200',
    serverGenerated: true,
    creatable: true,
    unusedImpact: 'Not currently referenced by any policy.',
    activeImpact:
      'Renaming updates the logical label only; server-generated key material and dependent policies remain unchanged.',
  },
  {
    value: 'fake_seed',
    label: 'Fake-data seed key',
    createLabel: 'Fake-data seed key (server-generated 256-bit)',
    badgeClass: 'bg-sky-50 text-sky-800 border-sky-200',
    serverGenerated: true,
    creatable: true,
    unusedImpact: 'Not currently referenced by any policy.',
    activeImpact:
      'Renaming updates the logical label only; server-generated key material and dependent policies remain unchanged.',
  },
  {
    value: 'connection_credential',
    label: 'Connection credential',
    createLabel: 'Connection credential (envelope-encrypted)',
    badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    serverGenerated: false,
    creatable: true,
    unusedImpact: 'Not currently referenced by any connection or sink.',
    activeImpact:
      'Saving a new credential updates dependent jobs without recreating connections or sinks.',
  },
  {
    value: 'backup_cert',
    label: 'Backup / TDE certificate',
    createLabel: 'Backup / TDE certificate (envelope-encrypted)',
    badgeClass: DEFAULT_BADGE_CLASS,
    serverGenerated: false,
    creatable: true,
    unusedImpact: 'Not currently referenced by any backup connection.',
    activeImpact:
      'Saving a new certificate updates future backup decryption runs without recreating connections.',
  },
  {
    value: 'webhook_signing',
    label: 'Webhook signing secret',
    createLabel: 'Webhook signing secret (envelope-encrypted)',
    badgeClass: 'bg-violet-50 text-violet-800 border-violet-200',
    serverGenerated: false,
    creatable: true,
    unusedImpact: 'Not currently referenced by any alert channel.',
    activeImpact:
      'Saving a new secret immediately applies to future webhook deliveries without recreating alert channels.',
  },
  {
    value: 'smtp_credential',
    label: 'SMTP relay credential',
    createLabel: 'SMTP relay credential (envelope-encrypted)',
    badgeClass: 'bg-violet-50 text-violet-800 border-violet-200',
    serverGenerated: false,
    creatable: true,
    unusedImpact: 'Not currently referenced by SMTP relay settings.',
    activeImpact:
      'Saving a new credential updates future email alert deliveries without reconfiguring SMTP relay settings.',
  },
  {
    value: 'ssh_tunnel_credential',
    label: 'SSH tunnel credential',
    createLabel: 'SSH tunnel credential (private key or password)',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    serverGenerated: false,
    creatable: true,
    unusedImpact: 'Not currently referenced by any SSH tunnel connection or sink.',
    activeImpact:
      'Saving a new credential updates future SSH tunnel sessions without recreating connections or sinks.',
  },
  {
    value: 'tls_client_cert',
    label: 'TLS client certificate',
    createLabel: 'TLS client certificate (mTLS, envelope-encrypted)',
    badgeClass: DEFAULT_BADGE_CLASS,
    serverGenerated: false,
    creatable: true,
    unusedImpact: 'Not currently referenced by any mTLS connection.',
    activeImpact:
      'Saving a new certificate updates future mTLS handshakes without recreating connections.',
  },
] as const satisfies readonly SecretPurposeMetadata[];

export type SecretPurposeValue = (typeof CREATABLE_SECRET_PURPOSES)[number]['value'];

const ADDITIONAL_SECRET_PURPOSES: readonly SecretPurposeMetadata[] = [
  {
    value: 'audit_signing',
    label: 'Audit signing key',
    createLabel: 'Audit signing key (server-generated)',
    badgeClass: DEFAULT_BADGE_CLASS,
    serverGenerated: true,
    creatable: false,
    unusedImpact: 'System-managed audit log signing key.',
    activeImpact:
      'Renaming updates the logical label only; server-generated audit signing material remains unchanged.',
  },
  {
    value: 'token_signing',
    label: 'Token signing key',
    createLabel: 'Token signing key (server-generated)',
    badgeClass: DEFAULT_BADGE_CLASS,
    serverGenerated: true,
    creatable: false,
    unusedImpact: 'System-managed session token signing key.',
    activeImpact:
      'Renaming updates the logical label only; server-generated token signing material remains unchanged.',
  },
  {
    value: 'credential_kem',
    label: 'Credential KEM key',
    createLabel: 'Credential KEM key (server-generated)',
    badgeClass: DEFAULT_BADGE_CLASS,
    serverGenerated: true,
    creatable: false,
    unusedImpact: 'System-managed post-quantum key encapsulation key.',
    activeImpact:
      'Renaming updates the logical label only; server-generated KEM key material remains unchanged.',
  },
  {
    value: 'sink_credential',
    label: 'Sink credential',
    createLabel: 'Sink credential (legacy, envelope-encrypted)',
    badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    serverGenerated: false,
    creatable: false,
    unusedImpact: 'Not currently referenced by any sink.',
    activeImpact: 'Saving a new credential updates dependent jobs without recreating sinks.',
  },
  {
    value: 'connection_auth',
    label: 'Connection auth',
    createLabel: 'Connection auth (legacy, envelope-encrypted)',
    badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    serverGenerated: false,
    creatable: false,
    unusedImpact: 'Not currently referenced by any connection or sink.',
    activeImpact:
      'Saving a new credential updates dependent jobs without recreating connections or sinks.',
  },
];

const SECRET_PURPOSE_BY_VALUE: ReadonlyMap<string, SecretPurposeMetadata> = new Map(
  [...CREATABLE_SECRET_PURPOSES, ...ADDITIONAL_SECRET_PURPOSES].map((entry) => [
    entry.value,
    entry,
  ]),
);

const KNOWN_ACRONYMS: Readonly<Record<string, string>> = {
  api: 'API',
  dek: 'DEK',
  hmac: 'HMAC',
  id: 'ID',
  kek: 'KEK',
  kem: 'KEM',
  kms: 'KMS',
  mtls: 'mTLS',
  pqc: 'PQC',
  smtp: 'SMTP',
  ssh: 'SSH',
  tde: 'TDE',
  tls: 'TLS',
  url: 'URL',
};

/**
 * Converts an unknown `snake_case` or `kebab-case` wire identifier into readable title-case text
 * while preserving common security/infrastructure acronyms.
 */
export function humanizeIdentifier(raw: string): string {
  const tokens = raw
    .trim()
    .split(/[_\-\s]+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return 'Unknown';
  return tokens
    .map((token) => {
      const lower = token.toLowerCase();
      if (Object.hasOwn(KNOWN_ACRONYMS, lower)) {
        return KNOWN_ACRONYMS[lower];
      }
      return `${lower.slice(0, 1).toUpperCase()}${lower.slice(1)}`;
    })
    .join(' ');
}

export function formatSecretPurposeLabel(purpose: string): string {
  return SECRET_PURPOSE_BY_VALUE.get(purpose)?.label ?? humanizeIdentifier(purpose);
}

export function getSecretPurposeBadgeClass(purpose: string): string {
  return SECRET_PURPOSE_BY_VALUE.get(purpose)?.badgeClass ?? DEFAULT_BADGE_CLASS;
}

export function isServerGeneratedPurpose(purpose: string): boolean {
  return SECRET_PURPOSE_BY_VALUE.get(purpose)?.serverGenerated ?? false;
}

interface UsageResourceMetadata {
  readonly kind: string;
  readonly chipPrefix: string;
  readonly singular: string;
  readonly plural: string;
}

const KNOWN_USAGE_RESOURCES: readonly UsageResourceMetadata[] = [
  { kind: 'connection', chipPrefix: 'Conn', singular: 'connection', plural: 'connections' },
  { kind: 'sink', chipPrefix: 'Sink', singular: 'sink', plural: 'sinks' },
  { kind: 'policy', chipPrefix: 'Policy', singular: 'policy', plural: 'policies' },
  {
    kind: 'notification_channel',
    chipPrefix: 'Alert',
    singular: 'alert channel',
    plural: 'alert channels',
  },
  {
    kind: 'smtp_settings',
    chipPrefix: 'SMTP',
    singular: 'SMTP setting',
    plural: 'SMTP settings',
  },
  { kind: 'probe_job', chipPrefix: 'Probe', singular: 'probe job', plural: 'probe jobs' },
];

const USAGE_RESOURCE_BY_KIND: ReadonlyMap<string, UsageResourceMetadata> = new Map(
  KNOWN_USAGE_RESOURCES.map((entry) => [entry.kind, entry]),
);

export function formatUsageChipLabel(usage: SecretUsageRef): string {
  const known = USAGE_RESOURCE_BY_KIND.get(usage.resource_kind);
  const prefix = known ? known.chipPrefix : humanizeIdentifier(usage.resource_kind);
  return `${prefix}: ${usage.resource_name}`;
}

export interface UsageImpactSummary {
  prefix: string;
  names: string[];
}

function joinNaturalList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`;
}

export function summarizeUsageImpact(usedBy: readonly SecretUsageRef[]): UsageImpactSummary | null {
  if (usedBy.length === 0) return null;

  const counts = new Map<string, number>();
  let unknownCount = 0;
  for (const usage of usedBy) {
    if (USAGE_RESOURCE_BY_KIND.has(usage.resource_kind)) {
      counts.set(usage.resource_kind, (counts.get(usage.resource_kind) ?? 0) + 1);
    } else {
      unknownCount += 1;
    }
  }

  const parts: string[] = [];
  for (const resource of KNOWN_USAGE_RESOURCES) {
    const count = counts.get(resource.kind) ?? 0;
    if (count > 0) {
      parts.push(`${count} ${count === 1 ? resource.singular : resource.plural}`);
    }
  }
  if (unknownCount > 0) {
    parts.push(`${unknownCount} ${unknownCount === 1 ? 'resource' : 'resources'}`);
  }

  return {
    prefix: `Used by ${joinNaturalList(parts)}: `,
    names: usedBy.map((u) => u.resource_name),
  };
}

export interface SecretEditImpactCopy {
  usageSummary: UsageImpactSummary | null;
  detail: string;
}

export function getSecretEditImpactCopy(
  purpose: string,
  usedBy: readonly SecretUsageRef[],
): SecretEditImpactCopy {
  const metadata = SECRET_PURPOSE_BY_VALUE.get(purpose);
  const usageSummary = summarizeUsageImpact(usedBy);
  if (!usageSummary) {
    return {
      usageSummary: null,
      detail: metadata?.unusedImpact ?? DEFAULT_UNUSED_IMPACT,
    };
  }
  return {
    usageSummary,
    detail: metadata?.activeImpact ?? DEFAULT_ACTIVE_IMPACT,
  };
}

export interface SecretBackendMetadata {
  readonly value: SecretStorageBackend;
  readonly label: string;
  readonly shortLabel: string;
  readonly badgeClass: string;
  readonly refPlaceholder: string;
  readonly refHelper: string;
}

export const EXTERNAL_SECRET_BACKENDS = [
  {
    value: 'aws_secrets_manager',
    label: 'AWS Secrets Manager',
    shortLabel: 'AWS SM',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    refPlaceholder: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:prod/db-cred',
    refHelper: 'Enter an AWS Secrets Manager ARN or secret name.',
  },
  {
    value: 'gcp_secret_manager',
    label: 'Google Cloud Secret Manager',
    shortLabel: 'GCP SM',
    badgeClass: 'bg-sky-50 text-sky-800 border-sky-200',
    refPlaceholder: 'projects/my-project/secrets/prod-db-cred/versions/latest',
    refHelper: 'Enter a GCP Secret Manager resource path (projects/.../secrets/...).',
  },
  {
    value: 'azure_key_vault',
    label: 'Azure Key Vault',
    shortLabel: 'Azure KV',
    badgeClass: 'bg-blue-50 text-blue-800 border-blue-200',
    refPlaceholder: 'https://my-vault.vault.azure.net/secrets/prod-db-cred',
    refHelper: 'Enter an Azure Key Vault secret URL or <vault>/<secret>[/<version>].',
  },
  {
    value: 'hashicorp_vault',
    label: 'HashiCorp Vault',
    shortLabel: 'Vault',
    badgeClass: 'bg-violet-50 text-violet-800 border-violet-200',
    refPlaceholder: 'secret/data/unbak/prod-db-cred#password',
    refHelper: 'Enter a Vault KV path (<mount>/<path>[#<field>]).',
  },
] as const satisfies readonly SecretBackendMetadata[];

export const INTERNAL_ENVELOPE_BACKEND: SecretBackendMetadata = {
  value: 'internal_envelope',
  label: 'Internal Envelope',
  shortLabel: 'Internal Envelope',
  badgeClass: 'bg-slate-100 text-slate-700 border-slate-200',
  refPlaceholder: '',
  refHelper: 'Envelope-encrypted under UNBAK_KEK_FILE (ADR 0008).',
};

export const ALL_SECRET_BACKENDS: readonly SecretBackendMetadata[] = [
  INTERNAL_ENVELOPE_BACKEND,
  ...EXTERNAL_SECRET_BACKENDS,
];

const SECRET_BACKEND_BY_VALUE: ReadonlyMap<SecretStorageBackend, SecretBackendMetadata> = new Map(
  ALL_SECRET_BACKENDS.map((entry) => [entry.value, entry]),
);

export function isExternalStorageBackend(
  backend: SecretStorageBackend | undefined | null,
): boolean {
  return Boolean(backend && backend !== 'internal_envelope');
}

export function formatSecretBackendLabel(backend: SecretStorageBackend | undefined | null): string {
  if (!backend) return INTERNAL_ENVELOPE_BACKEND.label;
  return SECRET_BACKEND_BY_VALUE.get(backend)?.label ?? backend;
}

export function getSecretBackendBadgeClass(
  backend: SecretStorageBackend | undefined | null,
): string {
  if (!backend) return INTERNAL_ENVELOPE_BACKEND.badgeClass;
  return SECRET_BACKEND_BY_VALUE.get(backend)?.badgeClass ?? DEFAULT_BADGE_CLASS;
}

export function getSecretBackendMetadata(
  backend: SecretStorageBackend | undefined | null,
): SecretBackendMetadata {
  if (!backend) return INTERNAL_ENVELOPE_BACKEND;
  return SECRET_BACKEND_BY_VALUE.get(backend) ?? INTERNAL_ENVELOPE_BACKEND;
}

export function truncateExternalRef(ref: string, maxLen = 36): string {
  if (ref.length <= maxLen) return ref;
  const head = Math.max(12, Math.floor((maxLen - 1) * 0.6));
  const tail = Math.max(8, maxLen - 1 - head);
  return `${ref.slice(0, head)}…${ref.slice(-tail)}`;
}

export interface FormatSecretOptionLabelOptions {
  includePurpose?: boolean;
  includeVersion?: boolean;
  prefix?: string;
  suffixNote?: string;
}

export function formatSecretOptionLabel(
  secret: Pick<SecretRef, 'name' | 'version' | 'purpose'> & {
    storage_backend?: SecretStorageBackend | null;
  },
  options?: FormatSecretOptionLabelOptions,
): string {
  const includePurpose = options?.includePurpose ?? false;
  const includeVersion = options?.includeVersion ?? true;
  const metaParts: string[] = [];
  if (includePurpose) {
    metaParts.push(formatSecretPurposeLabel(secret.purpose));
  }
  if (includeVersion) {
    metaParts.push(`v${secret.version}`);
  }
  if (isExternalStorageBackend(secret.storage_backend)) {
    const metadata = getSecretBackendMetadata(secret.storage_backend);
    const shortLabel =
      metadata.value === secret.storage_backend
        ? metadata.shortLabel
        : formatSecretBackendLabel(secret.storage_backend);
    metaParts.push(shortLabel);
  }
  const joinedMeta = metaParts.join(' · ');
  const detail = options?.suffixNote
    ? joinedMeta
      ? `${joinedMeta} — ${options.suffixNote}`
      : options.suffixNote
    : joinedMeta;
  const prefix = options?.prefix ? `${options.prefix} ` : '';
  return detail ? `${prefix}${secret.name} (${detail})` : `${prefix}${secret.name}`;
}

export function formatSecretResourceCardLabel(secret: Pick<SecretRef, 'name' | 'version'>): string {
  return `${secret.name} (v${secret.version})`;
}

export function formatSecretUpdatedStatusMessage(
  secret: Pick<SecretRef, 'name' | 'version' | 'storage_backend'>,
  valueUpdated: boolean,
): string {
  if (!valueUpdated) {
    return `Updated "${secret.name}" metadata.`;
  }
  if (isExternalStorageBackend(secret.storage_backend)) {
    return `Updated "${secret.name}" to v${secret.version} with a new external secret reference (${formatSecretBackendLabel(secret.storage_backend)}).`;
  }
  return `Updated "${secret.name}" to v${secret.version} with a newly encrypted secret value.`;
}

export function getSecretDeleteWarningCopy(
  backend: SecretStorageBackend | undefined | null,
): string {
  if (isExternalStorageBackend(backend)) {
    return `This secret is not referenced by any connection, sink, alert channel, or policy. Deleting it removes only the stored reference pointer in Unbak — the remote secret in ${formatSecretBackendLabel(backend)} is not deleted — and records a signed`;
  }
  return 'This secret is not referenced by any connection, sink, alert channel, or policy. Deleting it removes its envelope-encrypted material and records a signed';
}
