import type { SshTunnelMethod } from '../components/ConnectorFormFields';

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

export interface GuideChecklistItem {
  id: string;
  label: string;
  code?: string;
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
  host?: string;
  port?: string;
  uri?: string;
  database?: string;
  sslMode?: string;
  sshTunnelMethod?: SshTunnelMethod;
  sshTunnelHost?: string;
  sshTunnelPort?: string;
  objectStoreUrl?: string;
  namespace?: string;
  endpoint?: string;
}

function sanitizeIdentifier(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || !/^[A-Za-z0-9_.-]+$/.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

function sanitizePort(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim() ?? '';
  if (!/^\d{1,5}$/.test(trimmed)) {
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (parsed < 1 || parsed > 65535) {
    return fallback;
  }
  return String(parsed);
}

function sanitizeBucketOrContainer(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || !/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

function sanitizeAzureAccount(raw: string | undefined): string {
  const trimmed = raw?.trim().toLowerCase() ?? '';
  if (!trimmed || !/^[a-z0-9]{3,24}$/.test(trimmed)) {
    return '<storage-account>';
  }
  return trimmed;
}

function sanitizePosixPath(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || trimmed.includes('..') || !/^\/[A-Za-z0-9._/-]*$/.test(trimmed)) {
    return fallback;
  }
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
}

type ParsedObjectStoreUri =
  | {
      provider: 's3';
      scheme: 's3' | 's3a';
      bucket: string;
      displayPath: string;
    }
  | {
      provider: 'gcs';
      scheme: 'gs' | 'gcs';
      bucket: string;
      displayPath: string;
    }
  | {
      provider: 'azure';
      scheme: 'az' | 'abfs' | 'abfss';
      container: string;
      account: string;
      displayPath: string;
    }
  | {
      provider: 'file';
      scheme: 'file';
      path: string;
      displayPath: string;
    };

function parseObjectStoreUri(objectStoreUrl: string | undefined): ParsedObjectStoreUri {
  const trimmed = objectStoreUrl?.trim() ?? '';
  const withoutQueryOrFragment = trimmed.split(/[?#]/, 1)[0] ?? '';

  const fileMatch = /^file:\/\/(\/.*)$/i.exec(withoutQueryOrFragment);
  if (fileMatch) {
    const rawPath = fileMatch[1] ?? '';
    const safePath = sanitizePosixPath(rawPath, '/var/lib/unbak/iceberg');
    const displayPath = rawPath.length > 1 ? `file://${rawPath}` : 'file:///var/lib/unbak/iceberg/';
    return {
      provider: 'file',
      scheme: 'file',
      path: safePath,
      displayPath,
    };
  }

  const schemeMatch = /^(s3a|s3|gcs|gs|abfss|abfs|az):\/\/(.*)$/i.exec(withoutQueryOrFragment);
  if (!schemeMatch) {
    return {
      provider: 's3',
      scheme: 's3',
      bucket: 'synthetic-warehouse',
      displayPath: 's3://synthetic-warehouse/iceberg/',
    };
  }

  const scheme = schemeMatch[1]!.toLowerCase();
  const rest = schemeMatch[2] ?? '';
  const slashIdx = rest.indexOf('/');
  const authority = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  const pathPart = slashIdx === -1 ? '' : rest.slice(slashIdx);

  if (scheme === 's3' || scheme === 's3a') {
    const bucket = sanitizeBucketOrContainer(authority, 'synthetic-warehouse');
    const displayPath = authority
      ? `${scheme}://${authority}${pathPart}`
      : `${scheme}://${bucket}/iceberg/`;
    return {
      provider: 's3',
      scheme,
      bucket,
      displayPath,
    };
  }

  if (scheme === 'gs' || scheme === 'gcs') {
    const bucket = sanitizeBucketOrContainer(authority, 'synthetic-warehouse');
    const displayPath = authority
      ? `${scheme}://${authority}${pathPart}`
      : `${scheme}://${bucket}/iceberg/`;
    return {
      provider: 'gcs',
      scheme,
      bucket,
      displayPath,
    };
  }

  const azureScheme = scheme as 'az' | 'abfs' | 'abfss';
  let rawContainer = authority;
  let rawAccount: string | undefined;

  if (authority.includes('@')) {
    const firstAt = authority.indexOf('@');
    const lastAt = authority.lastIndexOf('@');
    if (firstAt === lastAt) {
      rawContainer = authority.slice(0, firstAt);
      const hostPart = authority.slice(firstAt + 1).toLowerCase();
      const hostNoPort = hostPart.endsWith(':443') ? hostPart.slice(0, -4) : hostPart;
      if (hostNoPort.endsWith('.dfs.core.windows.net')) {
        rawAccount = hostNoPort.slice(0, -'.dfs.core.windows.net'.length);
      } else if (hostNoPort.endsWith('.blob.core.windows.net')) {
        rawAccount = hostNoPort.slice(0, -'.blob.core.windows.net'.length);
      }
    }
  }

  const container = sanitizeBucketOrContainer(rawContainer, 'warehouse');
  const account = sanitizeAzureAccount(rawAccount);
  const displayPath = authority
    ? `${azureScheme}://${authority}${pathPart}`
    : azureScheme === 'az'
      ? `az://${container}/iceberg/`
      : `${azureScheme}://${container}@${account}.dfs.core.windows.net/iceberg/`;

  return {
    provider: 'azure',
    scheme: azureScheme,
    container,
    account,
    displayPath,
  };
}

function buildSshKeyscanCommand(host: string | undefined, port: string | undefined): string {
  const safeHost = host?.trim() || 'bastion.synthetic.example';
  const safePort = port?.trim() || '22';
  return `ssh-keyscan -p ${safePort} ${safeHost} | ssh-keygen -lf -`;
}

function buildPostgresGuide(ctx: SetupGuideContext): ConnectorSetupGuide {
  const host = ctx.host?.trim() || 'pg.synthetic.example';
  const port = sanitizePort(ctx.port, '5432');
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
          `Allowlist unbak worker egress IPs to port ${ctx.sshTunnelPort?.trim() || '22'} on ${ctx.sshTunnelHost?.trim() || 'bastion.synthetic.example'}, and allow bastion forwarding to ${host}:${port}.`,
          'Verify and paste the bastion SHA256 host key fingerprint to prevent MITM attacks during tunnel establishment.',
          sshMethod === 'ssh_key'
            ? 'Attach an ssh_tunnel_credential secret containing the OpenSSH private key (and optional passphrase).'
            : 'Attach an ssh_tunnel_credential secret containing the bastion password.',
        ];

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
          },
          {
            id: 'pg-role',
            label: 'Dedicated read-only role',
            code: 'unbak_ro',
          },
          {
            id: 'pg-ingress',
            label:
              sshMethod === 'none'
                ? 'Network ingress from unbak worker CIDR to PostgreSQL port'
                : 'Bastion ingress from unbak worker CIDR and forwarding to PostgreSQL',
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
  const rawUri = ctx.uri?.trim() ?? '';
  const isCloudUri = /^(?:s3|s3a|gs|gcs|az|abfs|abfss):\/\//i.test(rawUri);

  let backupDir = '/var/lib/unbak/backups';
  let backupFilePath = '/var/lib/unbak/backups/sample.bak';

  if (rawUri && !isCloudUri) {
    if (/^file:\/\//i.test(rawUri)) {
      const stripped = rawUri.replace(/^file:\/\//i, '');
      const safePath = sanitizePosixPath(stripped, '/var/lib/unbak/backups/sample.bak');
      backupFilePath = safePath;
      const lastSlash = safePath.lastIndexOf('/');
      if (lastSlash > 0) {
        backupDir = safePath.slice(0, lastSlash);
      }
    } else if (!rawUri.includes('..') && /^[A-Za-z0-9._/-]+$/.test(rawUri)) {
      const normalizedRel = rawUri.replace(/^\/+/, '');
      if (normalizedRel) {
        backupFilePath = `${backupDir}/${normalizedRel}`;
      }
    }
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
          },
          {
            id: 'bak-readable',
            label: "File placed inside the worker's --allowed-backup-dir",
            code: backupFilePath,
          },
          {
            id: 'bak-tde',
            label: 'TDE backup certificate secret attached if the backup is encrypted',
          },
        ],
      },
      {
        id: 'permissions',
        pillLabel: 'Permissions',
        title: 'Required Permissions',
        calloutBadge: isCloudUri ? 'Local discovery only' : 'Local worker directory',
        summary:
          'unbak-worker currently discovers local .bak files only; cloud object-store URI discovery is not yet enabled. Grant the unbak-worker OS user read access to the configured --allowed-backup-dir and .bak files, and attach a backup_cert secret if the backup is TDE-encrypted.',
        snippets: [
          {
            id: 'bak-local-perms',
            label: 'Local backup directory permissions',
            copyAriaLabel: 'Copy SQL Server local backup directory permissions command',
            code: `chmod 750 ${backupDir} && chmod 640 ${backupFilePath}`,
          },
        ],
      },
      {
        id: 'network',
        pillLabel: 'Storage & Security',
        title: 'Storage Path & Security',
        summary:
          "Use a relative filename (e.g. sample.bak) or a confined file:/// URI inside the worker's --allowed-backup-dir. Parent directory traversal (..) is rejected.",
        bullets: [
          'Cloud object storage URIs (s3://, gs://, az://) are not yet enabled for worker discovery; stage .bak files inside the local worker backup directory.',
          'Set Database Filter when a single backup set contains multiple databases and you only want to scan one.',
          'Keep backup encryption keys in Keys & Secrets with purpose backup_cert—never place keys in Advanced JSON.',
        ],
      },
      {
        id: 'errors',
        pillLabel: 'Common Errors',
        title: 'Common Errors',
        commonErrors: [
          {
            symptom: 'Worker discovery warning for cloud object-store URI',
            resolution:
              "Place the .bak file inside the worker's --allowed-backup-dir and use a relative path (e.g. sample.bak) or a confined file:/// URI.",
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
  const database = sanitizeIdentifier(ctx.database, 'clinical_sandbox');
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
          },
          {
            id: 'ch-db',
            label: 'Target database provisioned',
            code: database,
          },
          {
            id: 'ch-user',
            label: 'Dedicated ingest user stored in Keys & Secrets',
            code: 'unbak_writer',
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
  const parsedUri = parseObjectStoreUri(ctx.objectStoreUrl);
  const namespace = sanitizeIdentifier(ctx.namespace, 'claims_lake');

  let warehouseChecklistLabel: string;
  let permissionsBadge: string;
  let permissionsSummary: string;
  let permissionsSnippet: GuideSnippet;
  let accessDeniedResolution: string;

  switch (parsedUri.provider) {
    case 'gcs':
      warehouseChecklistLabel = 'Object store warehouse bucket ready';
      permissionsBadge = `Google Cloud Storage (${parsedUri.scheme}://)`;
      permissionsSummary =
        'Grant the configured service account roles/storage.objectUser on the target warehouse bucket so unbak can read, write, list, and delete Iceberg metadata and Parquet data files.';
      permissionsSnippet = {
        id: 'iceberg-gcs-iam',
        label: 'GCS IAM role binding',
        copyAriaLabel: 'Copy Apache Iceberg GCS IAM role binding',
        code: `gcloud storage buckets add-iam-policy-binding gs://${parsedUri.bucket} --member='serviceAccount:<service-account-email>' --role='roles/storage.objectUser'`,
      };
      accessDeniedResolution =
        'Verify the attached service account credential has roles/storage.objectUser on the target GCS bucket.';
      break;
    case 'azure':
      warehouseChecklistLabel = 'Object store warehouse container ready';
      permissionsBadge = `Azure ADLS (${parsedUri.scheme}://)`;
      permissionsSummary =
        'Grant the configured Service Principal Storage Blob Data Contributor access on the target warehouse container so unbak can write Iceberg metadata and Parquet data files.';
      permissionsSnippet = {
        id: 'iceberg-azure-role',
        label: 'Azure ADLS role assignment',
        copyAriaLabel: 'Copy Apache Iceberg Azure ADLS role assignment',
        code: `az role assignment create --role 'Storage Blob Data Contributor' --assignee <principal-id> --scope /subscriptions/<sub-id>/resourceGroups/<rg>/providers/Microsoft.Storage/storageAccounts/${parsedUri.account}/blobServices/default/containers/${parsedUri.container}`,
      };
      accessDeniedResolution =
        'Verify the attached Azure credential has Storage Blob Data Contributor on the target storage account container.';
      break;
    case 'file':
      warehouseChecklistLabel = 'Local warehouse directory ready';
      permissionsBadge = 'Local Filesystem (file:///)';
      permissionsSummary =
        'Ensure the unbak-worker OS user has read and write permissions on the local warehouse directory for Iceberg metadata commits and Parquet data files.';
      permissionsSnippet = {
        id: 'iceberg-local-perms',
        label: 'Local warehouse directory permissions',
        copyAriaLabel: 'Copy Apache Iceberg local directory permissions command',
        code: `mkdir -p ${parsedUri.path} && chmod 750 ${parsedUri.path}`,
      };
      accessDeniedResolution =
        'Verify the unbak-worker OS user owns or has read/write/execute permissions on the local warehouse directory.';
      break;
    case 's3':
      warehouseChecklistLabel = 'Object store warehouse bucket ready';
      permissionsBadge = `AWS S3 (${parsedUri.scheme}://)`;
      permissionsSummary =
        'Grant read, write, list, and delete access on the warehouse prefix (required for Iceberg metadata commits and atomic snapshot cleanup).';
      permissionsSnippet = {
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
        "arn:aws:s3:::${parsedUri.bucket}",
        "arn:aws:s3:::${parsedUri.bucket}/*"
      ]
    }
  ]
}`,
      };
      accessDeniedResolution =
        'Verify the attached connection_credential has s3:PutObject, s3:DeleteObject, and s3:ListBucket on the bucket and prefix.';
      break;
    default: {
      const _exhaustive: never = parsedUri;
      return _exhaustive;
    }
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
          {
            id: 'iceberg-bucket',
            label: warehouseChecklistLabel,
            code: parsedUri.displayPath,
          },
          {
            id: 'iceberg-ns',
            label: 'Target Iceberg namespace defined',
            code: namespace,
          },
          {
            id: 'iceberg-catalog',
            label: 'Optional Iceberg REST Catalog URI reachable over HTTPS',
          },
        ],
      },
      {
        id: 'permissions',
        pillLabel: 'Permissions',
        title: 'Required Permissions',
        calloutBadge: permissionsBadge,
        summary: permissionsSummary,
        snippets: [permissionsSnippet],
      },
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
            resolution: accessDeniedResolution,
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
