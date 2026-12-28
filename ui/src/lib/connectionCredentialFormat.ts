export type ConnectionCredentialFormat = 'aws_s3' | 'azure_blob' | 'database' | 'raw';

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
