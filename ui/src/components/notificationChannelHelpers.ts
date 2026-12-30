import { CircleCheck, ShieldExclamationPoint, TriangleExclamationPoint } from 'lucide-react';
import type {
  EventSeverity,
  NotificationChannelKind,
  NotificationDelivery,
  NotificationDeliveryStatus,
  PolicyEnvironment,
  RealtimeEventKind,
  SmtpTlsMode,
  TestNotificationChannelDraftResponse,
  TestWorkspaceSmtpSettingsResponse,
  WebhookCustomHeader,
  WebhookPayloadProperty,
} from '../api/types';
import type { TabItem } from './Tabs';

export interface EventOption {
  kind: RealtimeEventKind;
  label: string;
  description: string;
  badge?: string;
}

export const PRIMARY_EVENT_OPTIONS: readonly EventOption[] = [
  {
    kind: 'run_failed',
    label: 'Run failed',
    description: 'Terminal partition or pipeline execution failure',
  },
  {
    kind: 'pipeline_failure_warning',
    label: 'Pipeline failure warning',
    description: 'Scheduled pipeline reached its consecutive failure warning threshold',
  },
  {
    kind: 'pipeline_auto_disabled',
    label: 'Pipeline auto-paused',
    description: 'Scheduled pipeline auto-paused after repeated consecutive failures',
  },
  {
    kind: 'run_aborted',
    label: 'Run aborted',
    description: 'Operator-initiated abort of an active pipeline run',
  },
  {
    kind: 'schema_drift_breaking',
    label: 'Breaking schema drift',
    description: 'Removed tables/columns, type changes, or primary-key changes requiring action',
    badge: 'Action required',
  },
  {
    kind: 'schema_drift_non_breaking',
    label: 'Non-breaking schema drift',
    description: 'Additive tables, new columns, or non-breaking nullability updates',
  },
  {
    kind: 'policy_version_submitted',
    label: 'Policy version submitted',
    description: 'New policy version submitted for four-eyes review',
  },
];

export const ADDITIONAL_EVENT_OPTIONS: readonly EventOption[] = [
  {
    kind: 'run_committed',
    label: 'Run committed',
    description: 'De-identified run committed with compliance report',
  },
  {
    kind: 'policy_version_approved',
    label: 'Policy version approved',
    description: 'Four-eyes approval recorded for a policy version',
  },
  {
    kind: 'policy_version_rejected',
    label: 'Policy version rejected',
    description: 'Policy version rejected during four-eyes review',
  },
  {
    kind: 'sample_unmasked',
    label: 'Sample unmasked',
    description: 'Audited unmask of a masked column sample',
  },
  {
    kind: 'pqc_keys_rotated',
    label: 'PQC keys rotated',
    description: 'ML-KEM-768 or ML-DSA-65 control-plane key rotation',
  },
];

export const ALL_EVENT_LABELS: ReadonlyMap<RealtimeEventKind, string> = new Map(
  [...PRIMARY_EVENT_OPTIONS, ...ADDITIONAL_EVENT_OPTIONS].map((opt) => [opt.kind, opt.label]),
);

export function eventKindLabel(kind: RealtimeEventKind): string {
  const mapped = ALL_EVENT_LABELS.get(kind);
  if (mapped) {
    return mapped;
  }
  const readable = kind.replaceAll('_', ' ');
  return readable.length > 0 ? readable.charAt(0).toUpperCase() + readable.slice(1) : readable;
}

export const ENVIRONMENT_OPTIONS: readonly {
  value: PolicyEnvironment;
  label: string;
  description: string;
}[] = [
  {
    value: 'prod-analytics',
    label: 'Production (prod-analytics)',
    description: 'Production analytics pipelines and policies',
  },
  {
    value: 'lower-env',
    label: 'Lower / Staging (lower-env)',
    description: 'Staging, QA, and development pipelines',
  },
];

export function environmentLabel(env: PolicyEnvironment): string {
  return env === 'prod-analytics' ? 'prod-analytics' : 'lower-env';
}

export function formatPayloadPreview(preview: string | null | undefined): string {
  if (!preview) {
    return 'No request payload preview recorded.';
  }
  try {
    const parsed: unknown = JSON.parse(preview);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return preview;
  }
}

export const MAX_EMAIL_RECIPIENTS = 20;
export const MAX_CUSTOM_HEADERS = 16;
export const MAX_PAYLOAD_PROPERTIES = 32;
const BASIC_EMAIL_RE = /^[^\s@<>(),;:\\"[\]]+@[^\s@<>(),;:\\"[\]]+\.[^\s@<>(),;:\\"[\]]+$/;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export type GenericWebhookEditorTab = 'settings' | 'body';

export const GENERIC_WEBHOOK_TABS: readonly TabItem<GenericWebhookEditorTab>[] = [
  { id: 'settings', label: 'Settings & Headers' },
  { id: 'body', label: 'Message Body' },
];

interface SampleWebhookEventValues {
  readonly delivery_id: string;
  readonly event_id: string;
  readonly event_kind: RealtimeEventKind;
  readonly severity: EventSeverity;
  readonly occurred_at: string;
  readonly screen: string;
  readonly console_path: string;
  readonly actor_username: string;
  readonly actor_role: string;
  readonly resource_kind: string;
  readonly resource_id: string;
  readonly parent_id: string;
  readonly summary: string;
  readonly is_test: 'true' | 'false';
}

export const PRIMARY_WEBHOOK_VARIABLES: readonly (keyof SampleWebhookEventValues)[] = [
  'event_kind',
  'severity',
  'summary',
  'resource_id',
  'console_path',
  'occurred_at',
];

export const ADDITIONAL_WEBHOOK_VARIABLES: readonly (keyof SampleWebhookEventValues)[] = [
  'delivery_id',
  'event_id',
  'screen',
  'actor_username',
  'actor_role',
  'resource_kind',
  'parent_id',
  'is_test',
];

export const SAMPLE_WEBHOOK_EVENT_VALUES: SampleWebhookEventValues = {
  delivery_id: '00000000-0000-4000-80ff-000000000042',
  event_id: '00000000-0000-4000-80ee-000000000099',
  event_kind: 'pqc_keys_rotated',
  severity: 'warning',
  occurred_at: '2026-12-25T16:00:00Z',
  screen: 'security',
  console_path: '/security',
  actor_username: 'casey.admin',
  actor_role: 'admin',
  resource_kind: 'pqc_key',
  resource_id: 'key_01',
  parent_id: 'prod-analytics',
  summary: 'casey.admin rotated NIST PQC keys (KEM key_01, Audit audit_01)',
  is_test: 'false',
};

export interface CustomHeaderDraft {
  id: string;
  name: string;
  mode: 'plain' | 'secret';
  value: string;
  secretId: string;
  valuePrefix: string;
}

export interface PayloadPropertyDraft {
  id: string;
  key: string;
  valueTemplate: string;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isReservedHeaderName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return (
    lower === 'host' ||
    lower === 'content-length' ||
    lower === 'content-type' ||
    lower.startsWith('x-unbak-')
  );
}

function isSampleWebhookVariable(token: string): token is keyof SampleWebhookEventValues {
  return Object.hasOwn(SAMPLE_WEBHOOK_EVENT_VALUES, token);
}

export function renderWebhookTemplatePreview(template: string): string {
  let out = '';
  let i = 0;
  while (i < template.length) {
    const open = template.indexOf('{', i);
    if (open === -1) {
      out += template.slice(i);
      break;
    }
    out += template.slice(i, open);
    const close = template.indexOf('}', open + 1);
    if (close === -1) {
      out += template.slice(open);
      break;
    }
    const token = template.slice(open + 1, close);
    if (isSampleWebhookVariable(token)) {
      out += SAMPLE_WEBHOOK_EVENT_VALUES[token];
    } else {
      out += template.slice(open, close + 1);
    }
    i = close + 1;
  }
  return out;
}

export function toCustomHeaderDrafts(
  headers: readonly WebhookCustomHeader[] | undefined,
): CustomHeaderDraft[] {
  return (headers ?? []).map((h, idx) => ({
    id: `hdr-init-${idx}-${h.name}`,
    name: h.name,
    mode: h.secret_id ? 'secret' : 'plain',
    value: h.value ?? '',
    secretId: h.secret_id ?? '',
    valuePrefix: h.value_prefix ?? '',
  }));
}

export function toPayloadPropertyDrafts(
  properties: readonly WebhookPayloadProperty[] | undefined,
): PayloadPropertyDraft[] {
  return (properties ?? []).map((p, idx) => ({
    id: `prop-init-${idx}-${p.key}`,
    key: p.key,
    valueTemplate: p.value_template,
  }));
}

export function serializeCustomHeadersForCompare(headers: readonly CustomHeaderDraft[]): string {
  return JSON.stringify(
    headers.map((h) => ({
      name: h.name.trim(),
      mode: h.mode,
      value: h.mode === 'plain' ? h.value : '',
      secretId: h.mode === 'secret' ? h.secretId.trim() : '',
      valuePrefix: h.mode === 'secret' ? h.valuePrefix : '',
    })),
  );
}

export function serializePayloadPropertiesForCompare(
  mode: 'default' | 'custom',
  properties: readonly PayloadPropertyDraft[],
): string {
  if (mode === 'default') return 'default';
  return JSON.stringify(
    properties.map((p) => ({
      key: p.key.trim(),
      valueTemplate: p.valueTemplate,
    })),
  );
}

type CustomHeaderErrorField = 'name' | 'value' | 'secret' | 'prefix';

export interface CustomHeaderRowError {
  field: CustomHeaderErrorField;
  message: string;
}

export function customHeaderFieldId(rowId: string, field: CustomHeaderErrorField): string {
  return `notif-header-${field}-${rowId}`;
}

export function validateCustomHeadersDraft(rows: readonly CustomHeaderDraft[]): {
  rowErrors: Record<string, CustomHeaderRowError>;
  firstError: string | null;
  firstErrorFieldId: string | null;
  serialized: WebhookCustomHeader[];
} {
  const rowErrors: Record<string, CustomHeaderRowError> = {};
  let firstError: string | null = null;
  let firstErrorFieldId: string | null = null;
  const serialized: WebhookCustomHeader[] = [];
  const seen = new Set<string>();

  const recordError = (rowId: string, field: CustomHeaderErrorField, message: string) => {
    if (!rowErrors[rowId]) {
      rowErrors[rowId] = { field, message };
    }
    if (!firstError) {
      firstError = message;
      firstErrorFieldId = customHeaderFieldId(rowId, field);
    }
  };

  for (const row of rows) {
    const trimmedName = row.name.trim();
    if (!trimmedName) {
      recordError(row.id, 'name', 'Header name is required.');
      continue;
    }
    if (trimmedName.length > 128) {
      recordError(row.id, 'name', 'Header name must be at most 128 characters.');
      continue;
    }
    if (!HEADER_NAME_RE.test(trimmedName)) {
      recordError(
        row.id,
        'name',
        `Header name "${trimmedName}" contains invalid HTTP token characters.`,
      );
      continue;
    }
    if (isReservedHeaderName(trimmedName)) {
      recordError(
        row.id,
        'name',
        `Header "${trimmedName}" is reserved (Host, Content-Length, Content-Type, and X-Unbak-* cannot be overridden).`,
      );
      continue;
    }
    const lower = trimmedName.toLowerCase();
    if (seen.has(lower)) {
      recordError(row.id, 'name', `Duplicate header name "${trimmedName}".`);
      continue;
    }
    seen.add(lower);

    if (row.mode === 'plain') {
      if (!row.value.trim()) {
        recordError(row.id, 'value', `Enter a value for header "${trimmedName}".`);
        continue;
      }
      if (hasControlChars(row.value)) {
        recordError(
          row.id,
          'value',
          `Header "${trimmedName}" value must not contain control characters.`,
        );
        continue;
      }
      serialized.push({
        name: trimmedName,
        value: row.value,
        secret_id: null,
        value_prefix: null,
      });
    } else {
      const trimmedSecret = row.secretId.trim();
      if (!trimmedSecret) {
        recordError(
          row.id,
          'secret',
          `Select a webhook_signing secret for header "${trimmedName}".`,
        );
        continue;
      }
      if (hasControlChars(row.valuePrefix)) {
        recordError(
          row.id,
          'prefix',
          `Header "${trimmedName}" prefix must not contain control characters.`,
        );
        continue;
      }
      serialized.push({
        name: trimmedName,
        value: null,
        secret_id: trimmedSecret,
        value_prefix: row.valuePrefix ? row.valuePrefix : null,
      });
    }
  }

  return { rowErrors, firstError, firstErrorFieldId, serialized };
}

export function validatePayloadPropertiesDraft(
  mode: 'default' | 'custom',
  rows: readonly PayloadPropertyDraft[],
): {
  rowErrors: Record<string, string>;
  firstError: string | null;
  firstErrorRowId: string | null;
  serialized: WebhookPayloadProperty[];
} {
  if (mode === 'default') {
    return { rowErrors: {}, firstError: null, firstErrorRowId: null, serialized: [] };
  }
  if (rows.length === 0) {
    return {
      rowErrors: {},
      firstError: 'Add at least one custom JSON property, or switch back to Default payload.',
      firstErrorRowId: null,
      serialized: [],
    };
  }
  const rowErrors: Record<string, string> = {};
  let firstError: string | null = null;
  let firstErrorRowId: string | null = null;
  const serialized: WebhookPayloadProperty[] = [];
  const seen = new Set<string>();

  const recordError = (rowId: string, msg: string) => {
    if (!rowErrors[rowId]) {
      rowErrors[rowId] = msg;
    }
    if (!firstError) {
      firstError = msg;
      firstErrorRowId = rowId;
    }
  };

  for (const row of rows) {
    const trimmedKey = row.key.trim();
    if (!trimmedKey) {
      recordError(row.id, 'JSON property key is required.');
      continue;
    }
    if (trimmedKey.length > 128) {
      recordError(row.id, 'JSON property key must be at most 128 characters.');
      continue;
    }
    if (seen.has(trimmedKey)) {
      recordError(row.id, `Duplicate JSON property key "${trimmedKey}".`);
      continue;
    }
    seen.add(trimmedKey);
    serialized.push({
      key: trimmedKey,
      value_template: row.valueTemplate,
    });
  }

  return { rowErrors, firstError, firstErrorRowId, serialized };
}

export function isValidEmailAddress(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 254) return false;
  return BASIC_EMAIL_RE.test(trimmed);
}

export function channelKindLabel(kind: NotificationChannelKind): string {
  if (kind === 'slack_webhook') return 'Slack webhook';
  if (kind === 'email') return 'Email';
  return 'Generic HTTPS';
}

export function smtpTlsModeLabel(mode: SmtpTlsMode | null | undefined): string {
  return mode === 'tls' ? 'TLS' : 'STARTTLS';
}

export function maskUrlForDisplay(url: string): string {
  try {
    const parsed = new URL(url);
    if (
      (parsed.hostname === 'hooks.slack.com' || parsed.hostname.endsWith('.hooks.slack.com')) &&
      parsed.pathname.startsWith('/services/')
    ) {
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (parts.length >= 4) {
        return `${parsed.origin}/services/${parts[1]}/${parts[2]}/••••••`;
      }
    }
    return url;
  } catch {
    return url;
  }
}

export function deliveryStatusBadge(delivery: NotificationDelivery): {
  label: string;
  className: string;
  Icon: typeof CircleCheck;
} {
  const status: NotificationDeliveryStatus = delivery.status;
  if (status === 'delivered') {
    const code = delivery.http_status ?? 200;
    return {
      label: `${code} OK`,
      className: 'border-emerald-200 bg-emerald-50 text-emerald-800',
      Icon: CircleCheck,
    };
  }
  if (status === 'blocked') {
    return {
      label: delivery.http_status ? `Blocked (${delivery.http_status})` : 'Blocked (SSRF)',
      className: 'border-amber-200 bg-amber-50 text-amber-900',
      Icon: ShieldExclamationPoint,
    };
  }
  return {
    label: delivery.http_status ? `${delivery.http_status} Failed` : 'Failed',
    className: 'border-rose-200 bg-rose-50 text-rose-800',
    Icon: TriangleExclamationPoint,
  };
}

export function describeDriftRouting(selectedEvents: readonly RealtimeEventKind[]): {
  summary: string;
  highlighted: boolean;
} {
  const hasLegacy = selectedEvents.includes('schema_drift_detected');
  const routesBreaking = hasLegacy || selectedEvents.includes('schema_drift_breaking');
  const routesNonBreaking = hasLegacy || selectedEvents.includes('schema_drift_non_breaking');
  if (routesBreaking && routesNonBreaking) {
    return {
      summary: hasLegacy
        ? 'Breaking and non-breaking drift alerts enabled (via legacy schema_drift_detected subscription).'
        : 'Breaking and non-breaking drift alerts enabled for this channel.',
      highlighted: true,
    };
  }
  if (routesBreaking) {
    return {
      summary: 'Breaking drift alerts enabled · Non-breaking additions muted for this channel.',
      highlighted: true,
    };
  }
  if (routesNonBreaking) {
    return {
      summary: 'Non-breaking drift alerts enabled · Breaking drift alerts muted for this channel.',
      highlighted: false,
    };
  }
  return {
    summary: 'Schema drift alerts muted for this channel.',
    highlighted: false,
  };
}

export const DEFAULT_CHANNEL_EVENTS: readonly RealtimeEventKind[] = [
  'run_failed',
  'schema_drift_breaking',
];

export interface FeedbackMessage {
  kind: 'ok' | 'err';
  text: string;
}

export interface ChannelFormSnapshot {
  kind: NotificationChannelKind;
  name: string;
  url: string;
  recipients: readonly string[];
  secretId: string;
  hasBoundHeaderSecrets: boolean;
  customHeadersSerialized: string;
  payloadPropertiesSerialized: string;
  enabled: boolean;
  events: readonly RealtimeEventKind[];
  environments: readonly PolicyEnvironment[];
  pipelineIds: readonly string[];
}

export interface ChannelFieldErrors {
  name?: string;
  url?: string;
  recipients?: string;
  events?: string;
  payloadProperties?: string;
}

export interface SmtpFieldErrors {
  host?: string;
  port?: string;
  fromAddress?: string;
  testRecipient?: string;
}

export interface ValidatedSmtpBasePayload {
  host: string;
  port: number;
  tls_mode: SmtpTlsMode;
  from_address: string;
  username: string | null;
  secret_id: string | null;
}

export function formatSmtpTestFeedback(
  res: TestWorkspaceSmtpSettingsResponse,
  testRecipient?: string,
): FeedbackMessage {
  if (res.status === 'delivered') {
    const codeLabel = res.smtp_status ? ` (${res.smtp_status} OK)` : '';
    const targetSuffix = res.mode === 'test_email' && testRecipient ? ` to ${testRecipient}` : '';
    return {
      kind: 'ok',
      text: `SMTP relay verified: ${res.detail}${targetSuffix} in ${res.latency_ms} ms${codeLabel}`,
    };
  }
  const statusLabel = res.status === 'blocked' ? 'blocked' : 'failed';
  const codeLabel = res.smtp_status ? ` (SMTP ${res.smtp_status})` : '';
  return {
    kind: 'err',
    text: `SMTP relay test ${statusLabel}${codeLabel}: ${res.detail}`,
  };
}

export function formatDraftChannelTestFeedback(
  res: TestNotificationChannelDraftResponse,
): FeedbackMessage {
  if (res.status === 'delivered') {
    const protocol = res.channel_kind === 'email' ? 'SMTP' : 'HTTP';
    const fallbackCode = res.channel_kind === 'email' ? 250 : 200;
    const code = res.http_status ?? fallbackCode;
    return {
      kind: 'ok',
      text: `Draft test delivered: ${protocol} ${code} OK in ${res.latency_ms} ms (not yet saved)`,
    };
  }
  return {
    kind: 'err',
    text: `Draft test ${res.status}${res.error_detail ? `: ${res.error_detail}` : ''} (not yet saved)`,
  };
}
