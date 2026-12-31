export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const exp = Math.min(Math.floor(Math.log(Math.abs(bytes)) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** exp;
  const unit = units[exp] ?? 'B';
  return `${value >= 100 || exp === 0 ? value.toFixed(0) : value.toFixed(1)} ${unit}`;
}

const US_NUMBER_FORMATTER = new Intl.NumberFormat('en-US');

export function formatNumber(value: number): string {
  return US_NUMBER_FORMATTER.format(value);
}

export function formatPercent(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

export function formatShortHash(hash: string): string {
  return hash.length > 16 ? `${hash.slice(0, 12)}…${hash.slice(-4)}` : hash;
}

export function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

export function formatQualifiedTableName(schemaName: string, tableName: string): string {
  return schemaName ? `${schemaName}.${tableName}` : tableName;
}

/**
 * Formats an accessible name (`aria-label`) for a repeated row-level control using the
 * `<visible label> for <subject>` pattern so assistive technology users can distinguish
 * rows while preserving the visible label prefix for WCAG 2.2 SC 2.5.3 (Label in Name).
 */
export function formatRowActionLabel(action: string, subject: string): string {
  const trimmedAction = action.trim();
  const trimmedSubject = subject.trim();
  return trimmedSubject ? `${trimmedAction} for ${trimmedSubject}` : trimmedAction;
}

interface FormatRelativeTimeOptions {
  /** Current epoch timestamp in ms. When `null`, returns `subSecondLabel`. Defaults to `Date.now()`. */
  nowMs?: number | null;
  /** Label returned when `nowMs` is `null` or elapsed time is under 1 second. Defaults to `'just now'`. */
  subSecondLabel?: string;
  /** Value returned when `iso` cannot be parsed. Defaults to `subSecondLabel`. */
  invalidFallback?: string;
}

export function formatRelativeTime(iso: string, options: FormatRelativeTimeOptions = {}): string {
  const { nowMs, subSecondLabel = 'just now', invalidFallback = subSecondLabel } = options;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return invalidFallback;
  if (nowMs === null) return subSecondLabel;
  const effectiveNowMs = nowMs ?? Date.now();
  const diffMs = effectiveNowMs - ts;
  if (diffMs < 1_000) return subSecondLabel;
  const secs = Math.floor(diffMs / 1_000);
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

interface FormatFutureExpiryOptions {
  /** Current epoch timestamp in ms. Defaults to `Date.now()`. */
  nowMs?: number;
  /** Prefix prepended to the remaining duration. Defaults to `'Expires in'`. */
  prefix?: string;
  /** Label returned once the timestamp is at or in the past. Defaults to `'Expired'`. */
  expiredLabel?: string;
  /** Label returned when less than 1 minute remains. Defaults to `'<1m'`. */
  subMinuteLabel?: string;
  /** Value returned when `iso` cannot be parsed. Defaults to `iso`. */
  invalidFallback?: string;
}

export function formatFutureExpiry(iso: string, options: FormatFutureExpiryOptions = {}): string {
  const {
    nowMs,
    prefix = 'Expires in',
    expiredLabel = 'Expired',
    subMinuteLabel = '<1m',
    invalidFallback = iso,
  } = options;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return invalidFallback;
  const effectiveNowMs = nowMs ?? Date.now();
  const diffMs = ts - effectiveNowMs;
  if (diffMs <= 0) return expiredLabel;
  if (diffMs < 60_000) return `${prefix} ${subMinuteLabel}`;
  const totalMinutes = Math.floor(diffMs / 60_000);
  if (totalMinutes < 60) return `${prefix} ${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0 ? `${prefix} ${totalHours}h ${remMinutes}m` : `${prefix} ${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${prefix} ${days}d ${remHours}h` : `${prefix} ${days}d`;
}
