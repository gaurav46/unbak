export type ConnectionCredentialFormat = 'aws_s3' | 'azure_blob' | 'database' | 'raw';

export interface DatabaseUsernameGuidance {
  placeholder: string;
  hint: string;
}

/**
 * Returns connector-appropriate username placeholder and default-user hint copy
 * for the Database Credentials subform.
 */
export function resolveDatabaseUsernameGuidance(
  connectorKind?: string | null,
): DatabaseUsernameGuidance {
  const normalizedKind = (connectorKind ?? '').trim().toLowerCase();
  if (normalizedKind === 'clickhouse') {
    return {
      placeholder: 'e.g. unbak_writer',
      hint: 'Leave blank to use the ClickHouse default user.',
    };
  }
  if (normalizedKind === 'postgres') {
    return {
      placeholder: 'e.g. unbak_ro',
      hint: 'Leave blank to default to postgres.',
    };
  }
  return {
    placeholder: 'e.g. unbak_writer or unbak_ro',
    hint: 'Leave blank to use the engine default (postgres for PostgreSQL, default for ClickHouse).',
  };
}

/**
 * Infers the most appropriate default credential format from the active connector kind and URI.
 */
export function inferDefaultConnectionCredentialFormat(
  kind: string,
  uri?: string,
): ConnectionCredentialFormat {
  const normalizedKind = kind.trim().toLowerCase();
  if (normalizedKind === 'postgres' || normalizedKind === 'clickhouse') {
    return 'database';
  }
  const normalizedUri = (uri ?? '').trim().toLowerCase();
  if (normalizedUri.startsWith('s3://') || normalizedUri.startsWith('s3a://')) {
    return 'aws_s3';
  }
  if (
    normalizedUri.startsWith('az://') ||
    normalizedUri.startsWith('abfs://') ||
    normalizedUri.startsWith('abfss://')
  ) {
    return 'azure_blob';
  }
  return 'raw';
}
