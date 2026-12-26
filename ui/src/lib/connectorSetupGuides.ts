import type { SshTunnelMethod } from '../components/ConnectorFormFields';
import { hasUnsafeUriChars, parseStorageUri } from './storageUri';

export type SourceConnectorKind = 'mssql-bak' | 'postgres';
export type SinkConnectorKind = 'clickhouse' | 'iceberg';
export type ConnectorGuideKind = SourceConnectorKind | SinkConnectorKind;

export type GuideSectionId = 'prerequisites' | 'permissions' | 'tls' | 'ssh' | 'network' | 'errors';

const GUIDE_SECTION_IDS: ReadonlySet<string> = new Set<GuideSectionId>([
  'prerequisites',
  'permissions',
  'tls',
  'ssh',
  'network',
  'errors',
]);

export function isGuideSectionId(value: unknown): value is GuideSectionId {
  return typeof value === 'string' && GUIDE_SECTION_IDS.has(value);
}

export function resolveConnectorGuideKind(
  kind: string,
  fallback: ConnectorGuideKind,
): ConnectorGuideKind {
  switch (kind) {
    case 'mssql-bak':
    case 'postgres':
    case 'clickhouse':
    case 'iceberg':
      return kind;
    default:
      return fallback;
  }
}

export type GuidePrerequisiteStatus = 'configured' | 'unverified' | 'optional';

export interface GuideChecklistItem {
  id: string;
  label: string;
  code?: string;
  status: GuidePrerequisiteStatus;
}

export interface GuideSnippet {
  id: string;
  label: string;
  copyAriaLabel: string;
  code: string;
}

export interface GuideCommonError {
  symptom: string;
  resolution: string;
}

export interface GuideSection {
  id: GuideSectionId;
  pillLabel: string;
  title: string;
  summary?: string;
  calloutBadge?: string;
  checklist?: readonly GuideChecklistItem[];
  bullets?: readonly string[];
  snippets?: readonly GuideSnippet[];
  commonErrors?: readonly GuideCommonError[];
}

export interface ConnectorSetupGuide {
  kind: ConnectorGuideKind;
  connectorLabel: string;
  defaultHighlightSection: GuideSectionId;
  sections: readonly GuideSection[];
}

export interface SetupGuideContext {
  kind: ConnectorGuideKind;
  uri?: string;
  accountName?: string;
  secretId?: string;
  host?: string;
  database?: string;
  sslMode?: string;
  sshTunnelMethod?: SshTunnelMethod;
  sshTunnelHost?: string;
  sshTunnelPort?: string;
  objectStoreUrl?: string;
  namespace?: string;
  catalogUri?: string;
  endpoint?: string;
}

function getValidIdentifier(raw: string | undefined): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || !/^[A-Za-z0-9_.-]+$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function getValidHttpUri(raw: string | undefined): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || !/^https?:\/\//i.test(trimmed) || hasUnsafeUriChars(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
  } catch {
    return null;
  }
  return trimmed;
}

function buildS3ReadOnlyIamSnippet(bucket: string): GuideSnippet {
  return {
    id: 'bak-iam-policy',
    label: 'Read-only S3 IAM policy',
    copyAriaLabel: 'Copy SQL Server backup S3 IAM policy',
    code: `{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:ListBucket"],
      "Resource": [
        "arn:aws:s3:::${bucket}",
        "arn:aws:s3:::${bucket}/*"
      ]
    }
  ]
}`,
  };
}

function buildIcebergS3IamSnippet(bucket: string): GuideSnippet {
  return {
    id: 'iceberg-iam-policy',
    label: 'S3 warehouse IAM policy',
    copyAriaLabel: 'Copy Apache Iceberg S3 IAM policy',
    code: `{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "s3:GetObject",
        "s3:PutObject",
        "s3:DeleteObject",
        "s3:ListBucket"
      ],
      "Resource": [
        "arn:aws:s3:::${bucket}",
        "arn:aws:s3:::${bucket}/*"
      ]
    }
  ]
}`,
  };
}

function buildGcsIamSnippet(
  bucket: string,
  role: 'roles/storage.objectViewer' | 'roles/storage.objectUser',
  id: string,
  label: string,
  copyAriaLabel: string,
): GuideSnippet {
  return {
    id,
    label,
    copyAriaLabel,
    code: `gcloud storage buckets add-iam-policy-binding gs://${bucket} --member=serviceAccount:unbak-worker@PROJECT.iam.gserviceaccount.com --role=${role}`,
  };
}

function buildAzureRbacSnippet(
  container: string,
  account: string | null,
  role: 'Storage Blob Data Reader' | 'Storage Blob Data Contributor',
  id: string,
  label: string,
  copyAriaLabel: string,
): GuideSnippet {
  const safeAccount = account ?? '<STORAGE_ACCOUNT>';
  return {
    id,
    label,
    copyAriaLabel,
    code: `az role assignment create --assignee <WORKER_PRINCIPAL_ID> --role "${role}" --scope /subscriptions/<SUBSCRIPTION_ID>/resourceGroups/<RESOURCE_GROUP>/providers/Microsoft.Storage/storageAccounts/${safeAccount}/blobServices/default/containers/${container}`,
  };
}

const SSH_HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|[0-9A-Fa-f:]+)$/;

function buildSshKeyscanCommand(host: string | undefined, port: string | undefined): string {
  const trimmedHost = host?.trim() ?? '';
  const safeHost =
    trimmedHost && SSH_HOST_RE.test(trimmedHost) ? trimmedHost : 'bastion.synthetic.example';
  const trimmedPort = port?.trim() ?? '';
  const parsedPort = /^\d{1,5}$/.test(trimmedPort) ? Number(trimmedPort) : NaN;
  const safePort =
    Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? trimmedPort : '22';
  return `ssh-keyscan -p ${safePort} ${safeHost} | ssh-keygen -lf -`;
}

function buildPostgresGuide(ctx: SetupGuideContext): ConnectorSetupGuide {
  const host = ctx.host?.trim() || 'pg.synthetic.example';
  const sslMode = ctx.sslMode?.trim() || 'require';
  const sshMethod = ctx.sshTunnelMethod ?? 'none';
  const isVerifyMode = sslMode === 'verify-full' || sslMode === 'verify-ca';
  const isTlsDisabled = sslMode === 'disable';

  let tlsSummary: string;
  let tlsBadge: string;
  if (sslMode === 'verify-full') {
    tlsSummary = `When using verify-full, paste your internal root CA PEM certificate. unbak validates both the server certificate chain and hostname against ${host}.`;
    tlsBadge = 'Required for verify-full';
  } else if (sslMode === 'verify-ca') {
    tlsSummary = `When using verify-ca, paste your root CA PEM certificate. unbak verifies the server certificate chain against the CA without enforcing hostname matching on ${host}.`;
    tlsBadge = 'Required for verify-ca';
  } else if (isTlsDisabled) {
    tlsSummary =
      'TLS is disabled (sslmode=disable). Traffic is unencrypted and any pasted CA PEM or mTLS client certificate secret is omitted on save. Switch to require or verify-full for production databases.';
    tlsBadge = 'TLS disabled';
  } else {
    tlsSummary = `With sslmode=${sslMode}, TLS encryption is negotiated using WebPKI roots by default. Paste a custom CA PEM only for private CAs, or expand Client authentication (mTLS) to attach a tls_client_cert secret.`;
    tlsBadge = `Active mode: ${sslMode}`;
  }

  const sshBullets: string[] =
    sshMethod === 'none'
      ? [
          'Keep SSH Tunnel Method set to No Tunnel when unbak workers can reach PostgreSQL directly over private VPC routing.',
          'Select SSH Key Authentication (recommended) or Password Authentication if PostgreSQL is behind a jump host.',
        ]
      : [
          `Allowlist unbak worker egress IPs to port ${ctx.sshTunnelPort?.trim() || '22'} on ${ctx.sshTunnelHost?.trim() || 'bastion.synthetic.example'}, and allow bastion forwarding to ${host}:5432.`,
          'Verify and paste the bastion SHA256 host key fingerprint to prevent MITM attacks during tunnel establishment.',
          sshMethod === 'ssh_key'
            ? 'Attach an ssh_tunnel_credential secret containing the OpenSSH private key (and optional passphrase).'
            : 'Attach an ssh_tunnel_credential secret containing the bastion password.',
        ];

  const hasSecretId = Boolean(ctx.secretId?.trim());

  const defaultHighlightSection: GuideSectionId = isVerifyMode
    ? 'tls'
    : sshMethod !== 'none'
      ? 'ssh'
      : 'prerequisites';

  return {
    kind: 'postgres',
    connectorLabel: 'PostgreSQL',
    defaultHighlightSection,
    sections: [
      {
        id: 'prerequisites',
        pillLabel: 'Prerequisites',
        title: 'Prerequisites',
        checklist: [
          {
            id: 'pg-version',
            label: 'PostgreSQL 13+ reachable over TCP',
            status: 'unverified',
          },
          {
            id: 'pg-role',
            label: hasSecretId
              ? 'Connection secret selected (verify read-only role)'
              : 'Dedicated read-only role',
            code: 'unbak_ro',
            status: hasSecretId ? 'configured' : 'unverified',
          },
          {
            id: 'pg-ingress',
            label:
              sshMethod === 'none'
                ? 'Network ingress from unbak worker CIDR to PostgreSQL port'
                : 'Bastion ingress from unbak worker CIDR and forwarding to PostgreSQL',
            status: 'unverified',
          },
        ],
      },
      {
        id: 'permissions',
        pillLabel: 'Permissions',
        title: 'Required Permissions',
        summary:
          'Grant read-only schema and table access to a dedicated role, then store its credentials as an envelope-encrypted Connection credential secret under Secret Key.',
        snippets: [
          {
            id: 'pg-grants',
            label: 'Read-only SQL grants',
            copyAriaLabel: 'Copy PostgreSQL read-only SQL grants',
            code: `GRANT USAGE ON SCHEMA public TO unbak_ro;\nGRANT SELECT ON ALL TABLES IN SCHEMA public TO unbak_ro;`,
          },
        ],
      },
      {
        id: 'tls',
        pillLabel: 'TLS',
        title: 'TLS & Certificates',
        calloutBadge: tlsBadge,
        summary: tlsSummary,
        bullets: [
          'Paste only PEM certificate blocks (-----BEGIN CERTIFICATE-----). Private keys are rejected in the CA field.',
          'For mutual TLS, store client cert + key in Keys & Secrets with purpose tls_client_cert.',
        ],
      },
      {
        id: 'ssh',
        pillLabel: 'SSH Tunnel',
        title: 'SSH Tunnel',
        calloutBadge:
          sshMethod === 'none'
            ? 'Optional bastion routing'
            : sshMethod === 'ssh_key'
              ? 'SSH Key Authentication'
              : 'Password Authentication',
        bullets: sshBullets,
        snippets: [
          {
            id: 'pg-ssh-keyscan',
            label: 'Fetch bastion host key fingerprint',
            copyAriaLabel: 'Copy PostgreSQL bastion ssh-keyscan command',
            code: buildSshKeyscanCommand(ctx.sshTunnelHost, ctx.sshTunnelPort),
          },
        ],
      },
      {
        id: 'errors',
        pillLabel: 'Common Errors',
        title: 'Common Errors',
        commonErrors: [
          {
            symptom: 'permission denied for schema / table',
            resolution:
              'Run both GRANT USAGE ON SCHEMA and GRANT SELECT ON ALL TABLES for the role referenced by Secret Key.',
          },
          {
            symptom: 'certificate verify failed or hostname mismatch',
            resolution:
              'Ensure the pasted CA PEM matches the server issuer and that Host matches a SAN entry when using verify-full.',
          },
          {
            symptom: 'SSH host key fingerprint mismatch',
            resolution:
              'Re-run ssh-keyscan against the bastion host and port and paste the exact SHA256:... digest.',
          },
        ],
      },
    ],
  };
}

function buildMssqlBakGuide(ctx: SetupGuideContext): ConnectorSetupGuide {
  const parsedUri = parseStorageUri(ctx.uri, {
    allowRelative: true,
    accountName: ctx.accountName,
  });
  const hasSecretId = Boolean(ctx.secretId?.trim());
  const hasValidUri = parsedUri.kind !== 'empty' && parsedUri.kind !== 'invalid';

  let permissionsSection: GuideSection;
  if (parsedUri.kind === 'local') {
    permissionsSection = {
      id: 'permissions',
      pillLabel: 'Permissions',
      title: 'Required Permissions',
      summary:
        'Local backup paths do not require cloud IAM policies. Ensure the unbak-worker OS user has read access to the backup file inside the configured worker backup directory.',
      bullets: [
        'Place or mount the .bak file inside the worker backup root with read permissions for the unbak-worker user (e.g. chmod 0640 or matching group ownership).',
        'Attach a Backup / TDE certificate secret under Secret Key only when the backup is TDE-encrypted.',
      ],
    };
  } else if (parsedUri.kind === 'gcs') {
    permissionsSection = {
      id: 'permissions',
      pillLabel: 'Permissions',
      title: 'Required Permissions',
      summary:
        'Workers only need read access to the backup directory or object storage prefix. Attach a Connection credential or Backup / TDE certificate secret when reading from private storage or encrypted backups.',
      snippets: [
        buildGcsIamSnippet(
          parsedUri.bucket,
          'roles/storage.objectViewer',
          'bak-gcs-iam',
          'Read-only GCS IAM command',
          'Copy SQL Server backup GCS IAM command',
        ),
      ],
    };
  } else if (parsedUri.kind === 'azure') {
    permissionsSection = {
      id: 'permissions',
      pillLabel: 'Permissions',
      title: 'Required Permissions',
      summary:
        'Workers only need read access to the backup directory or object storage prefix. Attach a Connection credential or Backup / TDE certificate secret when reading from private storage or encrypted backups.',
      snippets: [
        buildAzureRbacSnippet(
          parsedUri.container,
          parsedUri.account,
          'Storage Blob Data Reader',
          'bak-azure-rbac',
          'Read-only Azure RBAC command',
          'Copy SQL Server backup Azure RBAC command',
        ),
      ],
    };
  } else {
    const bucket = parsedUri.kind === 's3' ? parsedUri.bucket : 'synthetic-backups';
    permissionsSection = {
      id: 'permissions',
      pillLabel: 'Permissions',
      title: 'Required Permissions',
      summary:
        'Workers only need read access to the backup directory or object storage prefix. Attach a Connection credential or Backup / TDE certificate secret when reading from private storage or encrypted backups.',
      snippets: [buildS3ReadOnlyIamSnippet(bucket)],
    };
  }

  return {
    kind: 'mssql-bak',
    connectorLabel: 'SQL Server (.bak)',
    defaultHighlightSection: 'prerequisites',
    sections: [
      {
        id: 'prerequisites',
        pillLabel: 'Prerequisites',
        title: 'Prerequisites',
        checklist: [
          {
            id: 'bak-full',
            label: 'Full SQL Server .bak backup file (non-differential)',
            status: 'unverified',
          },
          hasValidUri
            ? {
                id: 'bak-readable',
                label: 'Backup URI provided',
                code: parsedUri.displayUri,
                status: 'configured',
              }
            : {
                id: 'bak-readable',
                label: 'File placed inside the worker backup directory or object store prefix',
                status: 'unverified',
              },
          {
            id: 'bak-tde',
            label: 'TDE backup certificate secret attached if the backup is encrypted',
            status: hasSecretId ? 'configured' : 'optional',
          },
        ],
      },
      permissionsSection,
      {
        id: 'network',
        pillLabel: 'Storage & Security',
        title: 'Storage Path & Security',
        summary:
          'Use a relative filename (e.g. sample.bak) or a file:/// URI inside the configured worker backup directory. Parent directory traversal (..) is rejected.',
        bullets: [
          'Set Database Filter when a single backup set contains multiple databases and you only want to scan one.',
          'Configure Endpoint URL and Region only when connecting to S3-compatible object storage (such as MinIO or private VPC endpoints).',
          'Keep backup encryption keys in Keys & Secrets with purpose backup_cert—never place keys in Advanced JSON.',
        ],
      },
      {
        id: 'errors',
        pillLabel: 'Common Errors',
        title: 'Common Errors',
        commonErrors: [
          {
            symptom: 'Backup URI must start with a supported scheme',
            resolution:
              'Use a relative path like sample.bak, file:///var/lib/unbak/backups/sample.bak, or a valid s3://, gs://, or az:// URI.',
          },
          {
            symptom: 'File not found or path outside backup directory',
            resolution:
              'Verify the .bak file is mounted under the unbak-worker backup root and avoid .. segments.',
          },
          {
            symptom: 'Selected secret purpose not allowed',
            resolution:
              'Attach a secret with purpose connection_credential or backup_cert in Keys & Secrets.',
          },
        ],
      },
    ],
  };
}

function buildClickHouseGuide(ctx: SetupGuideContext): ConnectorSetupGuide {
  const validDatabase = getValidIdentifier(ctx.database);
  const database = validDatabase ?? 'clinical_sandbox';
  const hasSecretId = Boolean(ctx.secretId?.trim());
  const sshMethod = ctx.sshTunnelMethod ?? 'none';

  const sshBullets: string[] =
    sshMethod === 'none'
      ? [
          'Use the ClickHouse HTTP/HTTPS interface (ports 8123 or 8443), not the native TCP port 9000.',
          'Enable SSH Tunnel below if ClickHouse is only reachable through a private bastion host.',
        ]
      : [
          `Allowlist unbak worker egress to ${ctx.sshTunnelHost?.trim() || 'bastion.synthetic.example'}:${ctx.sshTunnelPort?.trim() || '22'} and permit forwarding to the ClickHouse HTTP endpoint.`,
          'Pin the bastion SHA256 host key fingerprint to prevent untrusted host connections.',
          'Attach an ssh_tunnel_credential secret for bastion authentication in addition to the ClickHouse Secret Key.',
        ];

  return {
    kind: 'clickhouse',
    connectorLabel: 'ClickHouse',
    defaultHighlightSection: sshMethod !== 'none' ? 'ssh' : 'prerequisites',
    sections: [
      {
        id: 'prerequisites',
        pillLabel: 'Prerequisites',
        title: 'Prerequisites',
        checklist: [
          {
            id: 'ch-http',
            label: 'ClickHouse HTTP/HTTPS interface enabled on port 8123 or 8443',
            status: 'unverified',
          },
          {
            id: 'ch-db',
            label: 'Target database provisioned',
            code: validDatabase ?? undefined,
            status: validDatabase ? 'configured' : 'unverified',
          },
          {
            id: 'ch-user',
            label: hasSecretId
              ? 'Connection secret selected (verify ingest user)'
              : 'Dedicated ingest user stored in Keys & Secrets',
            code: 'unbak_writer',
            status: hasSecretId ? 'configured' : 'unverified',
          },
        ],
      },
      {
        id: 'permissions',
        pillLabel: 'Permissions',
        title: 'Required Permissions',
        summary:
          'Grant table creation and write privileges scoped strictly to the target database, then attach the credentials via Secret Key.',
        snippets: [
          {
            id: 'ch-grants',
            label: 'ClickHouse ingest grants',
            copyAriaLabel: 'Copy ClickHouse ingest SQL grants',
            code: `CREATE DATABASE IF NOT EXISTS ${database};\nGRANT CREATE TABLE, INSERT, SELECT, ALTER ON ${database}.* TO unbak_writer;`,
          },
        ],
      },
      {
        id: 'ssh',
        pillLabel: 'Network & SSH',
        title: 'Network & SSH Tunnel',
        calloutBadge:
          sshMethod === 'none'
            ? 'Direct HTTP/HTTPS'
            : sshMethod === 'ssh_key'
              ? 'SSH Key Authentication'
              : 'Password Authentication',
        bullets: sshBullets,
        snippets: [
          {
            id: 'ch-ssh-keyscan',
            label: 'Fetch bastion host key fingerprint',
            copyAriaLabel: 'Copy ClickHouse bastion ssh-keyscan command',
            code: buildSshKeyscanCommand(ctx.sshTunnelHost, ctx.sshTunnelPort),
          },
        ],
      },
      {
        id: 'errors',
        pillLabel: 'Common Errors',
        title: 'Common Errors',
        commonErrors: [
          {
            symptom: 'Connection refused or protocol error on port 9000',
            resolution:
              'Switch Endpoint URL to the HTTP/HTTPS interface (e.g. http://clickhouse.synthetic.example:8123 or :8443).',
          },
          {
            symptom: 'HTTP 401 / Authentication failed',
            resolution:
              'Confirm Secret Key points to a connection_credential secret matching the ClickHouse username and password.',
          },
          {
            symptom: 'Database does not exist',
            resolution:
              'Run CREATE DATABASE before testing, or verify the Database field matches the granted schema name.',
          },
        ],
      },
    ],
  };
}

function buildIcebergGuide(ctx: SetupGuideContext): ConnectorSetupGuide {
  const parsedUri = parseStorageUri(ctx.objectStoreUrl, {
    allowRelative: false,
    accountName: ctx.accountName,
  });
  const hasValidUri = parsedUri.kind !== 'empty' && parsedUri.kind !== 'invalid';
  const validNamespace = getValidIdentifier(ctx.namespace);
  const validCatalogUri = getValidHttpUri(ctx.catalogUri);

  let permissionsSection: GuideSection;
  if (parsedUri.kind === 'local') {
    permissionsSection = {
      id: 'permissions',
      pillLabel: 'Permissions',
      title: 'Required Permissions',
      summary:
        'Local file:/// warehouse paths do not require cloud IAM policies. Ensure the unbak-worker OS user has read, write, and delete permissions on the target warehouse directory for Iceberg metadata commits.',
      bullets: [
        'Mount or provision the target directory with read, write, and delete permissions for the unbak-worker user so atomic metadata and Parquet writes succeed.',
      ],
    };
  } else if (parsedUri.kind === 'gcs') {
    permissionsSection = {
      id: 'permissions',
      pillLabel: 'Permissions',
      title: 'Required Permissions',
      summary:
        'Grant read, write, list, and delete access on the warehouse prefix (required for Iceberg metadata commits and atomic snapshot cleanup). For GCS use roles/storage.objectUser.',
      snippets: [
        buildGcsIamSnippet(
          parsedUri.bucket,
          'roles/storage.objectUser',
          'iceberg-gcs-iam',
          'GCS warehouse IAM command',
          'Copy Apache Iceberg GCS IAM command',
        ),
      ],
    };
  } else if (parsedUri.kind === 'azure') {
    permissionsSection = {
      id: 'permissions',
      pillLabel: 'Permissions',
      title: 'Required Permissions',
      summary:
        'Grant read, write, list, and delete access on the warehouse prefix (required for Iceberg metadata commits and atomic snapshot cleanup). For Azure ADLS use Storage Blob Data Contributor.',
      snippets: [
        buildAzureRbacSnippet(
          parsedUri.container,
          parsedUri.account,
          'Storage Blob Data Contributor',
          'iceberg-azure-rbac',
          'Azure ADLS warehouse RBAC command',
          'Copy Apache Iceberg Azure RBAC command',
        ),
      ],
    };
  } else {
    const bucket = parsedUri.kind === 's3' ? parsedUri.bucket : 'synthetic-warehouse';
    permissionsSection = {
      id: 'permissions',
      pillLabel: 'Permissions',
      title: 'Required Permissions',
      summary:
        'Grant read, write, list, and delete access on the warehouse prefix (required for Iceberg metadata commits and atomic snapshot cleanup). For GCS use roles/storage.objectUser; for Azure ADLS use Storage Blob Data Contributor.',
      snippets: [buildIcebergS3IamSnippet(bucket)],
    };
  }

  return {
    kind: 'iceberg',
    connectorLabel: 'Apache Iceberg',
    defaultHighlightSection: 'prerequisites',
    sections: [
      {
        id: 'prerequisites',
        pillLabel: 'Prerequisites',
        title: 'Prerequisites',
        checklist: [
          hasValidUri
            ? {
                id: 'iceberg-bucket',
                label: 'Object store warehouse URL provided',
                code: parsedUri.displayUri,
                status: 'configured',
              }
            : {
                id: 'iceberg-bucket',
                label: 'Object store warehouse bucket or container ready',
                status: 'unverified',
              },
          {
            id: 'iceberg-ns',
            label: 'Target Iceberg namespace defined',
            code: validNamespace ?? undefined,
            status: validNamespace ? 'configured' : 'unverified',
          },
          {
            id: 'iceberg-catalog',
            label: 'Optional Iceberg REST Catalog URI reachable over HTTPS',
            code: validCatalogUri ?? undefined,
            status: validCatalogUri ? 'unverified' : 'optional',
          },
        ],
      },
      permissionsSection,
      {
        id: 'network',
        pillLabel: 'Storage & Catalog',
        title: 'Storage URI & Catalog Security',
        summary:
          'Supported object store URI schemes are s3://, s3a://, gs://, gcs://, az://, abfs://, abfss://, and file:///.',
        bullets: [
          'AWS S3: s3://synthetic-warehouse/iceberg/ · GCS: gs://synthetic-warehouse/iceberg/ · Azure: abfss://warehouse@storage.dfs.core.windows.net/iceberg/',
          'Provide Endpoint URL only for S3-compatible stores (e.g. MinIO or private VPC gateways) using https://.',
          'Provide Catalog URI (https://catalog.synthetic.example) when registering tables in an Iceberg REST catalog.',
        ],
      },
      {
        id: 'errors',
        pillLabel: 'Common Errors',
        title: 'Common Errors',
        commonErrors: [
          {
            symptom: 'Object Store URL must use a supported scheme',
            resolution:
              'Start Object Store URL with s3://, gs://, az://, abfss://, or file:/// rather than https://.',
          },
          {
            symptom: '403 AccessDenied during metadata commit',
            resolution:
              'Verify the attached connection_credential has s3:PutObject, s3:DeleteObject, and s3:ListBucket on the bucket and prefix.',
          },
          {
            symptom: 'Catalog URI unreachable or TLS handshake failed',
            resolution:
              'Confirm the REST catalog accepts HTTPS requests from unbak workers and uses a trusted certificate.',
          },
        ],
      },
    ],
  };
}

export function getConnectorSetupGuide(context: SetupGuideContext): ConnectorSetupGuide {
  switch (context.kind) {
    case 'postgres':
      return buildPostgresGuide(context);
    case 'mssql-bak':
      return buildMssqlBakGuide(context);
    case 'clickhouse':
      return buildClickHouseGuide(context);
    case 'iceberg':
      return buildIcebergGuide(context);
    default: {
      const _exhaustive: never = context.kind;
      return _exhaustive;
    }
  }
}
