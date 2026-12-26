export const STORAGE_SCHEME_RE = /^(s3|s3a|gs|gcs|az|abfs|abfss|file):\/\//i;
const AZURE_SCHEME_RE = /^(az|abfs|abfss):\/\//i;
export const S3_SCHEME_RE = /^(s3|s3a):\/\//i;
export const AZURE_ACCOUNT_NAME_RE = /^[a-z0-9]{3,24}$/;

const BUCKET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const AZURE_CONTAINER_RE = /^[a-z0-9][a-z0-9-]*$/i;
const UNSAFE_URI_CHARS_RE = /[\s"'`$;|&<>\\]/;

export function hasUnsafeUriChars(value: string): boolean {
  if (UNSAFE_URI_CHARS_RE.test(value)) {
    return true;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

interface ParsedAzureUriInfo {
  isAzure: boolean;
  account: string | null;
  error?: string;
}

export function hasParentDirTraversal(input: string): boolean {
  if (input.includes('\\')) return true;
  if (/(^|\/)\.\.(\/|$)/.test(input)) return true;
  try {
    const decoded = decodeURIComponent(input);
    return decoded.includes('\\') || /(^|\/)\.\.(\/|$)/.test(decoded);
  } catch {
    return true;
  }
}

export function parseAzureUri(raw: string): ParsedAzureUriInfo {
  const trimmed = raw.trim();
  const schemeMatch = AZURE_SCHEME_RE.exec(trimmed);
  const rawScheme = schemeMatch?.[1];
  if (!schemeMatch || !rawScheme) {
    return { isAzure: false, account: null };
  }
  const scheme = rawScheme.toLowerCase();
  const rest = trimmed.slice(schemeMatch[0].length);
  if (rest.includes('?') || rest.includes('#')) {
    return {
      isAzure: true,
      account: null,
      error:
        'Azure URI must not contain query parameters or fragments; store credentials in Secrets instead.',
    };
  }
  const slashIdx = rest.indexOf('/');
  const authority = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  if (!authority) {
    return {
      isAzure: true,
      account: null,
      error: 'Azure URI is missing a container name.',
    };
  }
  if (authority.includes('@')) {
    if (scheme === 'az') {
      return {
        isAzure: true,
        account: null,
        error:
          'az:// URIs must not contain embedded credentials (@); use abfss://<container>@<account>.dfs.core.windows.net/<prefix> or enter Storage Account Name separately.',
      };
    }
    const firstAt = authority.indexOf('@');
    const lastAt = authority.lastIndexOf('@');
    const container = authority.slice(0, firstAt);
    const hostPart = authority.slice(lastAt + 1);
    if (firstAt !== lastAt || !container || container.includes(':')) {
      return {
        isAzure: true,
        account: null,
        error:
          'Azure URI must not contain embedded credentials; store SAS tokens or keys in Secrets instead.',
      };
    }
    const hostLower = hostPart.toLowerCase();
    const hostNoPort = hostLower.endsWith(':443') ? hostLower.slice(0, -4) : hostLower;
    let account: string;
    if (hostNoPort.endsWith('.dfs.core.windows.net')) {
      account = hostNoPort.slice(0, -'.dfs.core.windows.net'.length);
    } else if (hostNoPort.endsWith('.blob.core.windows.net')) {
      account = hostNoPort.slice(0, -'.blob.core.windows.net'.length);
    } else {
      return {
        isAzure: true,
        account: null,
        error:
          'Azure @-authority host must end with .dfs.core.windows.net or .blob.core.windows.net.',
      };
    }
    if (!AZURE_ACCOUNT_NAME_RE.test(account)) {
      return {
        isAzure: true,
        account: null,
        error:
          'Azure storage account in URI authority must be 3 to 24 lowercase letters and numbers (a-z, 0-9).',
      };
    }
    return { isAzure: true, account };
  }
  return { isAzure: true, account: null };
}

export type ParsedStorageUri =
  | { kind: 'empty' }
  | { kind: 'invalid' }
  | { kind: 's3'; bucket: string; displayUri: string }
  | { kind: 'gcs'; bucket: string; displayUri: string }
  | { kind: 'azure'; container: string; account: string | null; displayUri: string }
  | { kind: 'local'; displayUri: string };

export function parseStorageUri(
  raw: string | undefined,
  options: { allowRelative: boolean; accountName?: string },
): ParsedStorageUri {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) {
    return { kind: 'empty' };
  }
  if (hasUnsafeUriChars(trimmed) || hasParentDirTraversal(trimmed)) {
    return { kind: 'invalid' };
  }

  const schemeMatch = STORAGE_SCHEME_RE.exec(trimmed);
  if (!schemeMatch || !schemeMatch[1]) {
    const hasScheme = trimmed.includes('://') || /^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(trimmed);
    if (!options.allowRelative || hasScheme || trimmed.includes('?') || trimmed.includes('#')) {
      return { kind: 'invalid' };
    }
    return { kind: 'local', displayUri: trimmed };
  }

  const scheme = schemeMatch[1].toLowerCase();
  const rest = trimmed.slice(schemeMatch[0].length);

  if (scheme === 'file') {
    if (!rest.startsWith('/') || rest.length <= 1 || rest.includes('?') || rest.includes('#')) {
      return { kind: 'invalid' };
    }
    return { kind: 'local', displayUri: trimmed };
  }

  if (scheme === 'az' || scheme === 'abfs' || scheme === 'abfss') {
    const azureInfo = parseAzureUri(trimmed);
    if (!azureInfo.isAzure || azureInfo.error) {
      return { kind: 'invalid' };
    }
    const slashIdx = rest.indexOf('/');
    const authority = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
    const container = authority.includes('@')
      ? authority.slice(0, authority.indexOf('@'))
      : authority;
    if (!AZURE_CONTAINER_RE.test(container)) {
      return { kind: 'invalid' };
    }
    const normalizedFormAccount = options.accountName?.trim().toLowerCase() ?? '';
    const formAccount = AZURE_ACCOUNT_NAME_RE.test(normalizedFormAccount)
      ? normalizedFormAccount
      : null;
    return {
      kind: 'azure',
      container,
      account: azureInfo.account ?? formAccount,
      displayUri: trimmed,
    };
  }

  if (rest.includes('?') || rest.includes('#')) {
    return { kind: 'invalid' };
  }
  const slashIdx = rest.indexOf('/');
  const bucket = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  if (!bucket || !BUCKET_NAME_RE.test(bucket)) {
    return { kind: 'invalid' };
  }

  if (scheme === 's3' || scheme === 's3a') {
    return { kind: 's3', bucket, displayUri: trimmed };
  }
  if (scheme === 'gs' || scheme === 'gcs') {
    return { kind: 'gcs', bucket, displayUri: trimmed };
  }

  return { kind: 'invalid' };
}
