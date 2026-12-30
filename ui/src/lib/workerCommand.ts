const FALLBACK_SERVER_URL = 'http://127.0.0.1:8080';
const VITE_DEV_PORT = '5173';

export const DEFAULT_REMEDIATION_KEK_FILE = '/path/to/kek.json';
export const DEFAULT_REMEDIATION_ALLOWED_BACKUP_DIR = '/path/to/backups';

export interface DefaultServerUrlOptions {
  envServerUrl?: string;
  isDev?: boolean;
  windowOrigin?: string;
}

export type ServerUrlValidation = { ok: true; url: string } | { ok: false; error: string };

export type WorkerPathValidation =
  { ok: true; value: string | null } | { ok: false; error: string };

export interface WorkerSnippetOptions {
  zone?: string | null;
  kekFile?: string | null;
  allowedBackupDir?: string | null;
}

export interface WorkerRemediationCommandOptions
  extends DefaultServerUrlOptions, WorkerSnippetOptions {}

export function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Loopback hosts never leave this machine, so a token sent to them over plain HTTP is not exposed
 * on the network. `hostname` comes from a parsed URL, which already lowercases names and normalises
 * IPv4 shorthand (`127.1`) and IPv6 (`[::1]`).
 */
function isLoopbackHostname(hostname: string): boolean {
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
  if (hostname === '[::1]') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

const PLAIN_HTTP_REMOTE_ERROR =
  'Use https:// for remote servers: plain http:// would send your API token unencrypted. ' +
  'http:// is only allowed for localhost and 127.0.0.1.';

export function isViteDevProxyUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      isLoopbackHostname(parsed.hostname) &&
      parsed.port === VITE_DEV_PORT
    );
  } catch {
    return false;
  }
}

export function validateServerUrl(raw: string): ServerUrlValidation {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter a server URL starting with https://.' };
  }
  if (hasControlCharacters(trimmed) || /[\s'"`\\]/.test(trimmed)) {
    return {
      ok: false,
      error: 'Server URL must not contain quotes, whitespace, or control characters.',
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      error: 'Enter a valid http:// or https:// origin (for example https://unbak.example.com).',
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: 'Server URL must use http:// or https://.',
    };
  }
  if (parsed.origin === 'null' || !parsed.hostname) {
    return {
      ok: false,
      error: 'Enter a valid http:// or https:// origin (for example https://unbak.example.com).',
    };
  }
  if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) {
    return { ok: false, error: PLAIN_HTTP_REMOTE_ERROR };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: 'Server URL must not include embedded credentials.',
    };
  }
  if ((parsed.pathname && !/^\/+$/.test(parsed.pathname)) || parsed.search || parsed.hash) {
    return {
      ok: false,
      error: 'Enter an origin URL without a path, query string, or fragment.',
    };
  }
  return { ok: true, url: parsed.origin.replace(/\/+$/, '') };
}

export function resolveDefaultServerUrl(options?: DefaultServerUrlOptions): string {
  const envUrl = options?.envServerUrl ?? import.meta.env.VITE_WORKER_SERVER_URL;
  if (typeof envUrl === 'string' && envUrl.trim()) {
    const validated = validateServerUrl(envUrl);
    if (validated.ok) {
      return validated.url;
    }
  }
  const origin =
    options?.windowOrigin ??
    (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
      ? window.location.origin
      : undefined);
  const isDev = options?.isDev ?? Boolean(import.meta.env.DEV);

  if (origin) {
    if (isDev && isViteDevProxyUrl(origin)) {
      return FALLBACK_SERVER_URL;
    }
    return origin.replace(/\/+$/, '');
  }
  return FALLBACK_SERVER_URL;
}

export function validateWorkerPath(raw: string, label: string): WorkerPathValidation {
  if (hasControlCharacters(raw)) {
    return {
      ok: false,
      error: `${label} must not contain control characters or newlines.`,
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  return { ok: true, value: trimmed };
}

export function escapePosixSingleQuoted(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildWorkerRemediationCommand(options?: WorkerRemediationCommandOptions): string {
  const serverUrl = resolveDefaultServerUrl(options);
  const args = ['unbak-worker'];
  const zone = options?.zone?.trim();
  if (zone) {
    args.push('--zone', escapePosixSingleQuoted(zone));
  }
  args.push(
    '--server-url',
    escapePosixSingleQuoted(serverUrl),
    '--worker-id',
    'worker-prod-1',
    '--token-file',
    '/path/to/worker-token',
  );
  const rawKekFile =
    options?.kekFile === undefined ? DEFAULT_REMEDIATION_KEK_FILE : options.kekFile;
  const kekFile = rawKekFile?.trim();
  if (kekFile) {
    args.push('--kek-file', escapePosixSingleQuoted(kekFile));
  }
  const rawAllowedBackupDir =
    options?.allowedBackupDir === undefined
      ? DEFAULT_REMEDIATION_ALLOWED_BACKUP_DIR
      : options.allowedBackupDir;
  const allowedBackupDir = rawAllowedBackupDir?.trim();
  if (allowedBackupDir) {
    args.push('--allowed-backup-dir', escapePosixSingleQuoted(allowedBackupDir));
  }
  return args.join(' ');
}
