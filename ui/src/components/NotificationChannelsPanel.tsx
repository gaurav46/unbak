import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type SubmitEvent,
} from 'react';
import {
  Bell,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CodeXml,
  Funnel,
  Globe,
  Info,
  Lock,
  Mail,
  MessageSquare,
  PenLine,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Server,
  ShieldExclamationPoint,
  Trash,
  TriangleExclamationPoint,
  X,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  useClearWorkspaceSmtpSettings,
  useCreateNotificationChannel,
  useDeleteNotificationChannel,
  useKeys,
  useNotificationChannels,
  useNotificationDeliveries,
  usePipelines,
  useRetryNotificationDelivery,
  useTestNotificationChannel,
  useTestNotificationChannelDraft,
  useTestWorkspaceSmtpSettings,
  useUpdateNotificationChannel,
  useUpdateWorkspaceSmtpSettings,
  useWorkspaceSmtpSettings,
} from '../api/hooks';
import type {
  EventSeverity,
  NotificationChannel,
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
import { AsyncSection } from './AsyncSection';
import { CreateSecretDialog } from './CreateSecretDialog';
import { formatSecretPurposeLabel, type SecretPurposeValue } from '../lib/secretMetadata';
import { EmptyState } from './EmptyState';
import {
  ActionButton,
  Checkbox,
  CheckboxGroup,
  ClearableTextInput,
  FieldError,
  FormField,
  OutlinedButton,
  Select,
  SoftDisabledButton,
  Switch,
  TextInput,
  focusFieldById,
  focusFirstCheckbox,
  Heading,
} from './FormControls';
import { InlineConfirmAction } from './InlineConfirmAction';
import { InlineDisclosure } from './InlineDisclosure';
import { LiveStatusRegion, LoadingStatus } from './LiveStatusRegion';
import { ModalDialog } from './ModalDialog';
import { PickerQueryState, QueryBackedSelect } from './PickerQueryState';
import { ScrollableRegion } from './ScrollableRegion';
import { Tabs, type TabItem } from './Tabs';
import { useSession } from '../context/SessionContext';
import { sameStringSet, type RegisterDirtyGuard, type RequestNavigation } from '../lib/dirtyGuard';
import { formatTimestamp } from '../lib/format';
import { useDismissFocusRestore, useListRemovalFocus } from '../lib/useDismissFocusRestore';
import { useFilteredResultAnnouncement } from '../lib/useFilteredResultAnnouncement';
import { useFocusHandoff } from '../lib/useFocusHandoff';
import { usePendingSet } from '../lib/usePendingSet';

interface EventOption {
  kind: RealtimeEventKind;
  label: string;
  description: string;
  badge?: string;
}

const PRIMARY_EVENT_OPTIONS: readonly EventOption[] = [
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

const ADDITIONAL_EVENT_OPTIONS: readonly EventOption[] = [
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

const ALL_EVENT_LABELS: ReadonlyMap<RealtimeEventKind, string> = new Map(
  [...PRIMARY_EVENT_OPTIONS, ...ADDITIONAL_EVENT_OPTIONS].map((opt) => [opt.kind, opt.label]),
);

function eventKindLabel(kind: RealtimeEventKind): string {
  const mapped = ALL_EVENT_LABELS.get(kind);
  if (mapped) {
    return mapped;
  }
  const readable = kind.replaceAll('_', ' ');
  return readable.length > 0 ? readable.charAt(0).toUpperCase() + readable.slice(1) : readable;
}

const ENVIRONMENT_OPTIONS: readonly {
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

function environmentLabel(env: PolicyEnvironment): string {
  return env === 'prod-analytics' ? 'prod-analytics' : 'lower-env';
}

function formatPayloadPreview(preview: string | null | undefined): string {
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

const MAX_EMAIL_RECIPIENTS = 20;
const MAX_CUSTOM_HEADERS = 16;
const MAX_PAYLOAD_PROPERTIES = 32;
const BASIC_EMAIL_RE = /^[^\s@<>(),;:\\"[\]]+@[^\s@<>(),;:\\"[\]]+\.[^\s@<>(),;:\\"[\]]+$/;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

type GenericWebhookEditorTab = 'settings' | 'body';

const GENERIC_WEBHOOK_TABS: readonly TabItem<GenericWebhookEditorTab>[] = [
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

const PRIMARY_WEBHOOK_VARIABLES: readonly (keyof SampleWebhookEventValues)[] = [
  'event_kind',
  'severity',
  'summary',
  'resource_id',
  'console_path',
  'occurred_at',
];

const ADDITIONAL_WEBHOOK_VARIABLES: readonly (keyof SampleWebhookEventValues)[] = [
  'delivery_id',
  'event_id',
  'screen',
  'actor_username',
  'actor_role',
  'resource_kind',
  'parent_id',
  'is_test',
];

const SAMPLE_WEBHOOK_EVENT_VALUES: SampleWebhookEventValues = {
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

interface CustomHeaderDraft {
  id: string;
  name: string;
  mode: 'plain' | 'secret';
  value: string;
  secretId: string;
  valuePrefix: string;
}

interface PayloadPropertyDraft {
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

function renderWebhookTemplatePreview(template: string): string {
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

function toCustomHeaderDrafts(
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

function toPayloadPropertyDrafts(
  properties: readonly WebhookPayloadProperty[] | undefined,
): PayloadPropertyDraft[] {
  return (properties ?? []).map((p, idx) => ({
    id: `prop-init-${idx}-${p.key}`,
    key: p.key,
    valueTemplate: p.value_template,
  }));
}

function serializeCustomHeadersForCompare(headers: readonly CustomHeaderDraft[]): string {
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

function serializePayloadPropertiesForCompare(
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

interface CustomHeaderRowError {
  field: CustomHeaderErrorField;
  message: string;
}

function customHeaderFieldId(rowId: string, field: CustomHeaderErrorField): string {
  return `notif-header-${field}-${rowId}`;
}

function validateCustomHeadersDraft(rows: readonly CustomHeaderDraft[]): {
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

function validatePayloadPropertiesDraft(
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

function isValidEmailAddress(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 254) return false;
  return BASIC_EMAIL_RE.test(trimmed);
}

function channelKindLabel(kind: NotificationChannelKind): string {
  if (kind === 'slack_webhook') return 'Slack webhook';
  if (kind === 'email') return 'Email';
  return 'Generic HTTPS';
}

function smtpTlsModeLabel(mode: SmtpTlsMode | null | undefined): string {
  return mode === 'tls' ? 'TLS' : 'STARTTLS';
}

function maskUrlForDisplay(url: string): string {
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

function deliveryStatusBadge(delivery: NotificationDelivery): {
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

function describeDriftRouting(selectedEvents: readonly RealtimeEventKind[]): {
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

const DEFAULT_CHANNEL_EVENTS: readonly RealtimeEventKind[] = [
  'run_failed',
  'schema_drift_breaking',
];

interface ChannelFormSnapshot {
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

interface ChannelFieldErrors {
  name?: string;
  url?: string;
  recipients?: string;
  events?: string;
  payloadProperties?: string;
}

interface SmtpFieldErrors {
  host?: string;
  port?: string;
  fromAddress?: string;
  testRecipient?: string;
}

interface ValidatedSmtpBasePayload {
  host: string;
  port: number;
  tls_mode: SmtpTlsMode;
  from_address: string;
  username: string | null;
  secret_id: string | null;
}

interface OptionCheckboxItemProps {
  id: string;
  label: string;
  description: string;
  badge?: string;
  checked: boolean;
  onChange: () => void;
}

function OptionCheckboxItem({
  id,
  label,
  description,
  badge,
  checked,
  onChange,
}: OptionCheckboxItemProps) {
  return (
    <div className="flex items-start gap-2.5 select-none">
      <Checkbox id={id} checked={checked} onChange={onChange} className="mt-0.5" />
      <label htmlFor={id} className="min-w-0 cursor-pointer">
        <span className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-slate-900">
          <span>{label}</span>
          {badge && (
            <span className="rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-900">
              {badge}
            </span>
          )}
        </span>
        <span className="block text-[11px] text-slate-500">{description}</span>
      </label>
    </div>
  );
}

export interface NotificationChannelsPanelProps {
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onRequestNavigation?: RequestNavigation;
}

export function NotificationChannelsPanel({
  onRegisterDirtyGuard,
  onRequestNavigation,
}: NotificationChannelsPanelProps = {}) {
  const { hasPermission } = useSession();
  const canReadKeys = hasPermission('keys:read');
  const canManageKeys = hasPermission('keys:manage');
  const canReadCatalog = hasPermission('catalog:read');

  const smtpQuery = useWorkspaceSmtpSettings(true);
  const channelsQuery = useNotificationChannels(true);
  const keysQuery = useKeys(canReadKeys);
  const pipelinesQuery = usePipelines(canReadCatalog);
  const [deliveryChannelFilter, setDeliveryChannelFilter] = useState('');

  const smtpSettings = smtpQuery.data;
  const channels = useMemo(() => channelsQuery.data ?? [], [channelsQuery.data]);
  const effectiveDeliveryChannelFilter =
    channelsQuery.isSuccess &&
    deliveryChannelFilter &&
    !channels.some((channel) => channel.id === deliveryChannelFilter)
      ? ''
      : deliveryChannelFilter;

  const deliveriesQuery = useNotificationDeliveries(true, {
    ...(effectiveDeliveryChannelFilter ? { channel_id: effectiveDeliveryChannelFilter } : {}),
    limit: 50,
  });

  const updateSmtpSettings = useUpdateWorkspaceSmtpSettings();
  const clearSmtpSettings = useClearWorkspaceSmtpSettings();
  const testSmtpSettings = useTestWorkspaceSmtpSettings();
  const createChannel = useCreateNotificationChannel();
  const updateChannel = useUpdateNotificationChannel();
  const deleteChannel = useDeleteNotificationChannel();
  const testChannel = useTestNotificationChannel();
  const testChannelDraft = useTestNotificationChannelDraft();
  const retryDelivery = useRetryNotificationDelivery();

  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const recipientInputRef = useRef<HTMLInputElement | null>(null);
  const smtpHostInputRef = useRef<HTMLInputElement | null>(null);
  const configuredChannelsHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const configureSmtpButtonRef = useRef<HTMLButtonElement | null>(null);
  const deliveryChannelFilterRef = useRef<HTMLSelectElement | null>(null);
  const pipelinesFieldsetRef = useRef<HTMLFieldSetElement | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editBaseline, setEditBaseline] = useState<ChannelFormSnapshot | null>(null);
  const [kind, setKind] = useState<NotificationChannelKind>('slack_webhook');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [recipients, setRecipients] = useState<string[]>([]);
  const [recipientDraft, setRecipientDraft] = useState('');
  const [secretId, setSecretId] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [selectedEvents, setSelectedEvents] = useState<RealtimeEventKind[]>([
    ...DEFAULT_CHANNEL_EVENTS,
  ]);
  const [selectedEnvironments, setSelectedEnvironments] = useState<PolicyEnvironment[]>([]);
  const [selectedPipelineIds, setSelectedPipelineIds] = useState<string[]>([]);
  const [showMoreEvents, setShowMoreEvents] = useState(false);

  const nextDraftRowIdRef = useRef(1);
  const [webhookEditorTab, setWebhookEditorTab] = useState<GenericWebhookEditorTab>('settings');
  const [customHeaders, setCustomHeaders] = useState<CustomHeaderDraft[]>([]);
  const [payloadMode, setPayloadMode] = useState<'default' | 'custom'>('default');
  const [payloadProperties, setPayloadProperties] = useState<PayloadPropertyDraft[]>([]);
  const [showMoreVariables, setShowMoreVariables] = useState(false);
  const [showLiveJsonPreview, setShowLiveJsonPreview] = useState(true);
  const [headerRowErrors, setHeaderRowErrors] = useState<Record<string, CustomHeaderRowError>>({});
  const [propertyRowErrors, setPropertyRowErrors] = useState<Record<string, string>>({});
  const [variableChipStatus, setVariableChipStatus] = useState('');
  const lastFocusedPropInputRef = useRef<{ rowId: string; input: HTMLInputElement | null }>({
    rowId: '',
    input: null,
  });
  const pendingFocusFieldRef = useRef<{
    fieldId: string;
    tab: GenericWebhookEditorTab | null;
  } | null>(null);
  const [focusRequestSeq, setFocusRequestSeq] = useState(0);
  const webhookRowFocusHandoff = useFocusHandoff([
    customHeaders.length,
    payloadProperties.length,
    webhookEditorTab,
  ]);

  const requestFieldFocus = useCallback((fieldId: string, targetTab?: GenericWebhookEditorTab) => {
    if (targetTab) {
      setWebhookEditorTab(targetTab);
    }
    pendingFocusFieldRef.current = { fieldId, tab: targetTab ?? null };
    setFocusRequestSeq((seq) => seq + 1);
  }, []);

  const cancelPendingFieldFocus = useCallback(() => {
    pendingFocusFieldRef.current = null;
  }, []);

  const handleWebhookTabChange = useCallback(
    (nextTab: GenericWebhookEditorTab) => {
      cancelPendingFieldFocus();
      webhookRowFocusHandoff.cancelFocus();
      setWebhookEditorTab(nextTab);
    },
    [cancelPendingFieldFocus, webhookRowFocusHandoff],
  );

  useEffect(() => {
    const pending = pendingFocusFieldRef.current;
    if (!pending) return;
    if (pending.tab && webhookEditorTab !== pending.tab) {
      return;
    }
    focusFieldById(pending.fieldId);
    pendingFocusFieldRef.current = null;
  }, [focusRequestSeq, webhookEditorTab]);

  const [fieldErrors, setFieldErrors] = useState<ChannelFieldErrors>({});
  const eventsGroupRef = useRef<HTMLFieldSetElement | null>(null);
  const [formFeedback, setFormFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null,
  );
  const [smtpFeedback, setSmtpFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null,
  );
  const [channelFeedback, setChannelFeedback] = useState<{
    kind: 'ok' | 'err';
    text: string;
  } | null>(null);
  const [deliveryFeedback, setDeliveryFeedback] = useState<{
    kind: 'ok' | 'err';
    text: string;
  } | null>(null);
  const { isPending: isTestingChannel, run: runTestChannel } = usePendingSet();
  const { isPending: isTogglingChannel, run: runToggleChannel } = usePendingSet();
  const { isPending: isDeletingChannel, run: runDeleteChannel } = usePendingSet();
  const { isPending: isRetryingDelivery, run: runRetryDelivery } = usePendingSet();
  const [expandedDeliveryId, setExpandedDeliveryId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [createSecretTarget, setCreateSecretTarget] = useState<
    'webhook' | 'smtp' | { kind: 'custom_header'; rowId: string } | null
  >(null);

  // Workspace SMTP Relay modal state
  const [smtpDialogOpen, setSmtpDialogOpen] = useState(false);
  const smtpMutationPendingRef = useRef(false);
  const isSmtpMutationPending =
    updateSmtpSettings.isPending || clearSmtpSettings.isPending || testSmtpSettings.isPending;
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState('587');
  const [smtpTlsMode, setSmtpTlsMode] = useState<SmtpTlsMode>('starttls');
  const [smtpFromAddress, setSmtpFromAddress] = useState('');
  const [smtpUsername, setSmtpUsername] = useState('');
  const [smtpSecretId, setSmtpSecretId] = useState('');
  const [smtpTestRecipient, setSmtpTestRecipient] = useState('');
  const [smtpFieldErrors, setSmtpFieldErrors] = useState<SmtpFieldErrors>({});
  const [smtpDialogFeedback, setSmtpDialogFeedback] = useState<{
    kind: 'ok' | 'err';
    text: string;
  } | null>(null);

  const deliveries = deliveriesQuery.data ?? [];
  const showInlineSmtpWarning =
    kind === 'email' && smtpQuery.isSuccess && !smtpSettings?.configured;
  const showFilteredDeliveriesEmpty =
    !deliveriesQuery.isLoading &&
    !deliveriesQuery.isError &&
    deliveries.length === 0 &&
    Boolean(effectiveDeliveryChannelFilter);

  const showSmtpError =
    smtpQuery.isError || (smtpQuery.isFetching && smtpQuery.errorUpdateCount > 0 && !smtpSettings);
  const showSmtpLoading = smtpQuery.isLoading && !showSmtpError;

  const armSmtpRetryFocusRestore = useDismissFocusRestore({
    isVisible: showSmtpError,
    returnFocusRef: configureSmtpButtonRef,
  });
  const armInlineSmtpBannerFocusRestore = useDismissFocusRestore({
    isVisible: showInlineSmtpWarning,
    returnFocusRef: configureSmtpButtonRef,
  });
  const armClearFilterFocusRestore = useDismissFocusRestore({
    isVisible: showFilteredDeliveriesEmpty,
    returnFocusRef: deliveryChannelFilterRef,
  });
  const secrets = keysQuery.data ?? [];
  const webhookSigningSecrets = secrets.filter((sec) => sec.purpose === 'webhook_signing');
  const smtpCredentialSecrets = secrets.filter((sec) => sec.purpose === 'smtp_credential');
  const trimmedSecretId = secretId.trim();
  const hasSelectedSecretInList =
    trimmedSecretId === '' || webhookSigningSecrets.some((sec) => sec.id === trimmedSecretId);
  const legacySelectedSecret = !hasSelectedSecretInList
    ? secrets.find((sec) => sec.id === trimmedSecretId)
    : undefined;
  const trimmedSmtpSecretId = smtpSecretId.trim();
  const hasSelectedSmtpSecretInList =
    trimmedSmtpSecretId === '' ||
    smtpCredentialSecrets.some((sec) => sec.id === trimmedSmtpSecretId);
  const legacySelectedSmtpSecret = !hasSelectedSmtpSecretInList
    ? secrets.find((sec) => sec.id === trimmedSmtpSecretId)
    : undefined;
  const pipelines = useMemo(() => pipelinesQuery.data ?? [], [pipelinesQuery.data]);
  const pipelineNameById = useMemo(
    () => new Map(pipelines.map((pipeline) => [pipeline.id, pipeline.name])),
    [pipelines],
  );
  const unresolvedPipelineIds = useMemo(() => {
    if (canReadCatalog) {
      if (!pipelinesQuery.isSuccess) {
        return [];
      }
      return selectedPipelineIds.filter((pid) => !pipelineNameById.has(pid));
    }
    return selectedPipelineIds;
  }, [canReadCatalog, pipelinesQuery.isSuccess, selectedPipelineIds, pipelineNameById]);
  const armUnresolvedPipelinesFocusRestore = useDismissFocusRestore({
    isVisible: unresolvedPipelineIds.length > 0,
    returnFocusRef: pipelinesFieldsetRef,
  });
  const {
    armRemovalFocus: armUnresolvedPipelineChipFocus,
    getItemRef: getUnresolvedPipelineChipRef,
  } = useListRemovalFocus({
    itemCount: unresolvedPipelineIds.length,
    fallbackRef: pipelinesFieldsetRef,
  });
  const removeUnresolvedPipelines = useCallback(() => {
    if (unresolvedPipelineIds.length === 0) {
      return;
    }
    armUnresolvedPipelinesFocusRestore();
    const toRemove = new Set(unresolvedPipelineIds);
    setSelectedPipelineIds((prev) => prev.filter((pid) => !toRemove.has(pid)));
  }, [unresolvedPipelineIds, armUnresolvedPipelinesFocusRestore]);
  const otherEventKinds = useMemo(() => {
    const result: RealtimeEventKind[] = [];
    const seen = new Set<RealtimeEventKind>();
    for (const evKind of [...(editBaseline?.events ?? []), ...selectedEvents]) {
      if (!ALL_EVENT_LABELS.has(evKind) && !seen.has(evKind)) {
        seen.add(evKind);
        result.push(evKind);
      }
    }
    return result;
  }, [editBaseline, selectedEvents]);
  const otherSubscribedEventCount = useMemo(
    () => otherEventKinds.filter((evKind) => selectedEvents.includes(evKind)).length,
    [otherEventKinds, selectedEvents],
  );
  const driftRoutingPreview = useMemo(() => describeDriftRouting(selectedEvents), [selectedEvents]);
  const filteredChannelName = useMemo(
    () => channels.find((ch) => ch.id === effectiveDeliveryChannelFilter)?.name ?? null,
    [channels, effectiveDeliveryChannelFilter],
  );

  const { notifyFilterChange: notifyDeliveryFilterChange } = useFilteredResultAnnouncement({
    filteredCount: deliveries.length,
    isLoading: deliveriesQuery.isLoading || deliveriesQuery.isFetching,
    isError: deliveriesQuery.isError,
    formatMessage: ({ filteredCount }) => {
      if (filteredCount === 0) {
        if (effectiveDeliveryChannelFilter) {
          return filteredChannelName
            ? `No deliveries match the "${filteredChannelName}" channel filter.`
            : 'No deliveries match this channel filter.';
        }
        return 'No outbound deliveries recorded yet.';
      }
      const noun = filteredCount === 1 ? 'delivery' : 'deliveries';
      if (effectiveDeliveryChannelFilter) {
        return filteredChannelName
          ? `Showing ${filteredCount} ${noun} for ${filteredChannelName}.`
          : `Showing ${filteredCount} ${noun} for the selected channel.`;
      }
      return `Showing ${filteredCount} ${noun} across all channels.`;
    },
  });

  const activeEmailChannelCount = useMemo(
    () => channels.filter((ch) => ch.kind === 'email' && ch.enabled).length,
    [channels],
  );
  const totalEmailChannelCount = useMemo(
    () => channels.filter((ch) => ch.kind === 'email').length,
    [channels],
  );
  const hasBoundSmtpSecret = Boolean(smtpSettings?.secret_id);
  const isSmtpEndpointLocked = !canManageKeys && hasBoundSmtpSecret;
  const isSmtpSecretLocked = !canManageKeys;
  const isWebhookEndpointLocked =
    !canManageKeys &&
    editingId !== null &&
    editBaseline?.kind === 'generic_webhook' &&
    (Boolean(editBaseline?.secretId) || Boolean(editBaseline?.hasBoundHeaderSecrets));
  const isWebhookSecretLocked = !canManageKeys;

  const isSmtpQuerySuccess = smtpQuery.isSuccess;

  const openSmtpDialog = useCallback(() => {
    if (!isSmtpQuerySuccess) {
      return;
    }
    setSmtpHost(smtpSettings?.host ?? '');
    setSmtpPort(String(smtpSettings?.port ?? 587));
    setSmtpTlsMode(smtpSettings?.tls_mode ?? 'starttls');
    setSmtpFromAddress(smtpSettings?.from_address ?? '');
    setSmtpUsername(smtpSettings?.username ?? '');
    setSmtpSecretId(smtpSettings?.secret_id ?? '');
    setSmtpTestRecipient('');
    setSmtpFieldErrors({});
    setSmtpDialogFeedback(null);
    setSmtpDialogOpen(true);
  }, [isSmtpQuerySuccess, smtpSettings]);

  const formatSmtpTestFeedback = (
    res: TestWorkspaceSmtpSettingsResponse,
    testRecipient?: string,
  ): { kind: 'ok' | 'err'; text: string } => {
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
  };

  const formatDraftChannelTestFeedback = (
    res: TestNotificationChannelDraftResponse,
  ): { kind: 'ok' | 'err'; text: string } => {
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
  };

  const handleTestSavedSmtp = async () => {
    if (
      !smtpSettings?.configured ||
      !smtpSettings.host ||
      !smtpSettings.port ||
      !smtpSettings.from_address
    ) {
      return;
    }
    setSmtpFeedback(null);
    try {
      const res = await testSmtpSettings.mutateAsync({
        host: smtpSettings.host,
        port: smtpSettings.port,
        tls_mode: smtpSettings.tls_mode ?? 'starttls',
        from_address: smtpSettings.from_address,
        username: smtpSettings.username ?? null,
        secret_id: smtpSettings.secret_id ?? null,
        test_recipient: null,
      });
      setSmtpFeedback(formatSmtpTestFeedback(res));
    } catch (err) {
      setSmtpFeedback({ kind: 'err', text: errorMessage(err) });
    }
  };

  const validateSmtpDraft = (options?: {
    includeTestRecipient?: boolean;
  }): {
    payload: ValidatedSmtpBasePayload;
    trimmedRecipient: string;
  } | null => {
    const trimmedHost = smtpHost.trim();
    const parsedPort = Number.parseInt(smtpPort.trim(), 10);
    const trimmedFrom = smtpFromAddress.trim();
    const trimmedRecipient = options?.includeTestRecipient ? smtpTestRecipient.trim() : '';
    const nextErrors: SmtpFieldErrors = {};
    if (!trimmedHost) {
      nextErrors.host = 'SMTP relay host is required.';
    }
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      nextErrors.port = 'Port must be an integer between 1 and 65535.';
    }
    if (!isValidEmailAddress(trimmedFrom)) {
      nextErrors.fromAddress = 'Enter a valid RFC 5322 sender email address.';
    }
    if (
      options?.includeTestRecipient &&
      trimmedRecipient &&
      !isValidEmailAddress(trimmedRecipient)
    ) {
      nextErrors.testRecipient = 'Enter a valid RFC 5322 test recipient email address.';
    }
    if (nextErrors.host || nextErrors.port || nextErrors.fromAddress || nextErrors.testRecipient) {
      setSmtpFieldErrors(nextErrors);
      if (nextErrors.host) focusFieldById('smtp-relay-host');
      else if (nextErrors.port) focusFieldById('smtp-relay-port');
      else if (nextErrors.fromAddress) focusFieldById('smtp-relay-from');
      else focusFieldById('smtp-relay-test-recipient');
      return null;
    }
    setSmtpFieldErrors({});
    return {
      payload: {
        host: trimmedHost,
        port: parsedPort,
        tls_mode: smtpTlsMode,
        from_address: trimmedFrom,
        username: smtpUsername.trim() ? smtpUsername.trim() : null,
        secret_id: trimmedSmtpSecretId ? trimmedSmtpSecretId : null,
      },
      trimmedRecipient,
    };
  };

  const handleCloseSmtpDialog = useCallback(() => {
    if (isSmtpMutationPending || smtpMutationPendingRef.current) {
      return;
    }
    setSmtpDialogOpen(false);
  }, [isSmtpMutationPending]);

  const handleTestDraftSmtp = async () => {
    if (isSmtpMutationPending || smtpMutationPendingRef.current) {
      return;
    }
    setSmtpDialogFeedback(null);
    const validated = validateSmtpDraft({ includeTestRecipient: true });
    if (!validated) return;
    smtpMutationPendingRef.current = true;
    try {
      const res = await testSmtpSettings.mutateAsync({
        ...validated.payload,
        test_recipient: validated.trimmedRecipient ? validated.trimmedRecipient : null,
      });
      setSmtpDialogFeedback(formatSmtpTestFeedback(res, validated.trimmedRecipient || undefined));
    } catch (err) {
      setSmtpDialogFeedback({ kind: 'err', text: errorMessage(err) });
    } finally {
      smtpMutationPendingRef.current = false;
    }
  };

  const handleSaveSmtpSettings = async (ev: SubmitEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (isSmtpMutationPending || smtpMutationPendingRef.current) {
      return;
    }
    setSmtpDialogFeedback(null);
    const validated = validateSmtpDraft();
    if (!validated) return;
    smtpMutationPendingRef.current = true;
    try {
      const saved = await updateSmtpSettings.mutateAsync(validated.payload);
      armInlineSmtpBannerFocusRestore();
      setSmtpDialogOpen(false);
      setSmtpFeedback({
        kind: 'ok',
        text: `Saved workspace SMTP relay (${saved.host}:${saved.port}, ${smtpTlsModeLabel(saved.tls_mode)}).`,
      });
    } catch (err) {
      setSmtpDialogFeedback({ kind: 'err', text: errorMessage(err) });
    } finally {
      smtpMutationPendingRef.current = false;
    }
  };

  const handleClearSmtpSettings = async () => {
    if (isSmtpMutationPending || smtpMutationPendingRef.current) {
      return;
    }
    setSmtpDialogFeedback(null);
    smtpMutationPendingRef.current = true;
    try {
      await clearSmtpSettings.mutateAsync();
      setSmtpDialogOpen(false);
      setSmtpFeedback({
        kind: 'ok',
        text: 'Cleared workspace SMTP relay configuration.',
      });
    } catch (err) {
      setSmtpDialogFeedback({ kind: 'err', text: errorMessage(err) });
    } finally {
      smtpMutationPendingRef.current = false;
    }
  };

  const commitRecipientDraft = useCallback(
    (rawDraft: string): { next: string[]; remainingDraft: string; error?: string } => {
      const tokens = rawDraft
        .split(/[\s,;]+/)
        .map((token) => token.trim())
        .filter(Boolean);
      if (tokens.length === 0) {
        return { next: recipients, remainingDraft: '' };
      }
      const next = [...recipients];
      const seen = new Set(next.map((email) => email.toLowerCase()));
      for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i]!;
        if (!isValidEmailAddress(token)) {
          return {
            next,
            remainingDraft: tokens.slice(i).join(', '),
            error: `"${token}" is not a valid email address.`,
          };
        }
        const lower = token.toLowerCase();
        if (seen.has(lower)) {
          continue;
        }
        if (next.length >= MAX_EMAIL_RECIPIENTS) {
          return {
            next,
            remainingDraft: tokens.slice(i).join(', '),
            error: `At most ${MAX_EMAIL_RECIPIENTS} recipient email addresses are allowed per channel.`,
          };
        }
        seen.add(lower);
        next.push(token);
      }
      return { next, remainingDraft: '' };
    },
    [recipients],
  );

  const handleRecipientKeyDown = (ev: KeyboardEvent<HTMLInputElement>) => {
    if (ev.key === 'Enter' || ev.key === ',' || ev.key === ';') {
      ev.preventDefault();
      if (!recipientDraft.trim()) return;
      const { next, remainingDraft, error } = commitRecipientDraft(recipientDraft);
      setRecipients(next);
      setRecipientDraft(remainingDraft);
      if (error) {
        setFieldErrors((prev) => ({ ...prev, recipients: error }));
      } else {
        setFieldErrors((prev) => (prev.recipients ? { ...prev, recipients: undefined } : prev));
      }
    } else if (ev.key === 'Backspace' && recipientDraft === '' && recipients.length > 0) {
      setRecipients((prev) => prev.slice(0, -1));
      setFieldErrors((prev) => (prev.recipients ? { ...prev, recipients: undefined } : prev));
    }
  };

  const handleRecipientBlur = () => {
    if (!recipientDraft.trim()) return;
    const { next, remainingDraft, error } = commitRecipientDraft(recipientDraft);
    setRecipients(next);
    setRecipientDraft(remainingDraft);
    if (error) {
      setFieldErrors((prev) => ({ ...prev, recipients: error }));
    } else {
      setFieldErrors((prev) => (prev.recipients ? { ...prev, recipients: undefined } : prev));
    }
  };

  const removeRecipient = (emailToRemove: string) => {
    setRecipients((prev) => prev.filter((item) => item !== emailToRemove));
    setFieldErrors((prev) => (prev.recipients ? { ...prev, recipients: undefined } : prev));
    recipientInputRef.current?.focus();
  };

  const resetFormFields = useCallback(() => {
    cancelPendingFieldFocus();
    webhookRowFocusHandoff.cancelFocus();
    lastFocusedPropInputRef.current = { rowId: '', input: null };
    setEditingId(null);
    setEditBaseline(null);
    setKind('slack_webhook');
    setName('');
    setUrl('');
    setRecipients([]);
    setRecipientDraft('');
    setSecretId('');
    setWebhookEditorTab('settings');
    setCustomHeaders([]);
    setPayloadMode('default');
    setPayloadProperties([]);
    setHeaderRowErrors({});
    setPropertyRowErrors({});
    setVariableChipStatus('');
    setEnabled(true);
    setSelectedEvents([...DEFAULT_CHANNEL_EVENTS]);
    setSelectedEnvironments([]);
    setSelectedPipelineIds([]);
    setFieldErrors({});
  }, [cancelPendingFieldFocus, webhookRowFocusHandoff]);

  const resetFormToNewRaw = useCallback(() => {
    resetFormFields();
    setFormFeedback(null);
    nameInputRef.current?.focus();
  }, [resetFormFields]);

  const loadChannelForEditRaw = useCallback(
    (channel: NotificationChannel) => {
      cancelPendingFieldFocus();
      webhookRowFocusHandoff.cancelFocus();
      lastFocusedPropInputRef.current = { rowId: '', input: null };
      const loadedHeaders = toCustomHeaderDrafts(channel.custom_headers);
      const loadedProps = toPayloadPropertyDrafts(channel.payload_properties);
      const loadedPayloadMode: 'default' | 'custom' = loadedProps.length > 0 ? 'custom' : 'default';
      const baseline: ChannelFormSnapshot = {
        kind: channel.kind,
        name: channel.name,
        url: channel.url,
        recipients: [...(channel.recipients ?? [])],
        secretId: channel.secret_id ?? '',
        hasBoundHeaderSecrets: loadedHeaders.some(
          (header) => header.mode === 'secret' && header.secretId.trim().length > 0,
        ),
        customHeadersSerialized: serializeCustomHeadersForCompare(loadedHeaders),
        payloadPropertiesSerialized: serializePayloadPropertiesForCompare(
          loadedPayloadMode,
          loadedProps,
        ),
        enabled: channel.enabled,
        events: [...channel.events],
        environments: [...(channel.environments ?? [])],
        pipelineIds: [...(channel.pipeline_ids ?? [])],
      };
      setEditingId(channel.id);
      setEditBaseline(baseline);
      setKind(baseline.kind);
      setName(baseline.name);
      setUrl(baseline.url);
      setRecipients([...baseline.recipients]);
      setRecipientDraft('');
      setSecretId(baseline.secretId);
      setWebhookEditorTab('settings');
      setCustomHeaders(loadedHeaders);
      setPayloadMode(loadedPayloadMode);
      setPayloadProperties(loadedProps);
      setHeaderRowErrors({});
      setPropertyRowErrors({});
      setVariableChipStatus('');
      setEnabled(baseline.enabled);
      setSelectedEvents([...baseline.events]);
      setSelectedEnvironments([...baseline.environments]);
      setSelectedPipelineIds([...baseline.pipelineIds]);
      if (channel.events.some((ev) => ADDITIONAL_EVENT_OPTIONS.some((opt) => opt.kind === ev))) {
        setShowMoreEvents(true);
      }
      setFieldErrors({});
      setFormFeedback(null);
      nameInputRef.current?.focus();
    },
    [cancelPendingFieldFocus, webhookRowFocusHandoff],
  );

  const guardAction = (action: () => void) => {
    if (onRequestNavigation) {
      onRequestNavigation(action);
    } else {
      action();
    }
  };

  const resetFormToNew = () => {
    guardAction(resetFormToNewRaw);
  };

  const loadChannelForEdit = (channel: NotificationChannel) => {
    if (editingId === channel.id) {
      nameInputRef.current?.focus();
      return;
    }
    guardAction(() => loadChannelForEditRaw(channel));
  };

  const isDirty = useMemo(() => {
    const baseline: ChannelFormSnapshot = editBaseline ?? {
      kind: 'slack_webhook',
      name: '',
      url: '',
      recipients: [],
      secretId: '',
      hasBoundHeaderSecrets: false,
      customHeadersSerialized: '[]',
      payloadPropertiesSerialized: 'default',
      enabled: true,
      events: DEFAULT_CHANNEL_EVENTS,
      environments: [],
      pipelineIds: [],
    };
    return (
      kind !== baseline.kind ||
      name !== baseline.name ||
      url !== baseline.url ||
      recipientDraft.trim() !== '' ||
      !sameStringSet(recipients, baseline.recipients) ||
      secretId !== baseline.secretId ||
      (kind === 'generic_webhook' &&
        (serializeCustomHeadersForCompare(customHeaders) !== baseline.customHeadersSerialized ||
          serializePayloadPropertiesForCompare(payloadMode, payloadProperties) !==
            baseline.payloadPropertiesSerialized)) ||
      enabled !== baseline.enabled ||
      !sameStringSet(selectedEvents, baseline.events) ||
      !sameStringSet(selectedEnvironments, baseline.environments) ||
      !sameStringSet(selectedPipelineIds, baseline.pipelineIds)
    );
  }, [
    editBaseline,
    kind,
    name,
    url,
    recipients,
    recipientDraft,
    secretId,
    customHeaders,
    payloadMode,
    payloadProperties,
    enabled,
    selectedEvents,
    selectedEnvironments,
    selectedPipelineIds,
  ]);

  const saveDisabledReason = useMemo(() => {
    if (!name.trim()) return 'Channel name is required.';
    if (kind === 'email') {
      const { next, error } = commitRecipientDraft(recipientDraft);
      if (error) return error;
      if (next.length === 0) return 'Add at least one valid recipient email address.';
    } else if (!url.trim().startsWith('https://')) {
      return 'Endpoint URL must start with https:// (plain HTTP is blocked in production).';
    }
    if (kind === 'generic_webhook') {
      const headerValidation = validateCustomHeadersDraft(customHeaders);
      if (headerValidation.firstError) return headerValidation.firstError;
      const propValidation = validatePayloadPropertiesDraft(payloadMode, payloadProperties);
      if (propValidation.firstError) return propValidation.firstError;
    }
    if (selectedEvents.length === 0) return 'Select at least one subscribed event.';
    return undefined;
  }, [
    kind,
    name,
    url,
    recipientDraft,
    commitRecipientDraft,
    customHeaders,
    payloadMode,
    payloadProperties,
    selectedEvents.length,
  ]);
  const canSave = saveDisabledReason === undefined;

  const validateChannelFields = useCallback(
    (
      mode: 'save' | 'draft_test' = 'save',
    ): {
      error: string | null;
      effectiveRecipients: string[];
      serializedHeaders: WebhookCustomHeader[];
      serializedProperties: WebhookPayloadProperty[];
    } => {
      const trimmedName = name.trim();
      const trimmedUrl = url.trim();
      const nextFieldErrors: ChannelFieldErrors = {};
      let effectiveRecipients = recipients;
      if (mode === 'save' && !trimmedName) {
        nextFieldErrors.name = 'Channel name is required.';
      }
      if (kind === 'email') {
        const committed = commitRecipientDraft(recipientDraft);
        effectiveRecipients = committed.next;
        if (committed.next.length !== recipients.length) {
          setRecipients(committed.next);
        }
        if (committed.remainingDraft !== recipientDraft) {
          setRecipientDraft(committed.remainingDraft);
        }
        if (committed.error) {
          nextFieldErrors.recipients = committed.error;
        } else if (effectiveRecipients.length === 0) {
          nextFieldErrors.recipients = 'Add at least one valid recipient email address.';
        }
      } else if (!trimmedUrl.startsWith('https://')) {
        nextFieldErrors.url =
          'Endpoint URL must start with https:// (plain HTTP is blocked in production).';
      }
      if (mode === 'save' && selectedEvents.length === 0) {
        nextFieldErrors.events = 'Select at least one subscribed event.';
      }

      const headerValidation =
        kind === 'generic_webhook'
          ? validateCustomHeadersDraft(customHeaders)
          : { rowErrors: {}, firstError: null, firstErrorFieldId: null, serialized: [] };
      const propValidation =
        kind === 'generic_webhook'
          ? validatePayloadPropertiesDraft(payloadMode, payloadProperties)
          : { rowErrors: {}, firstError: null, firstErrorRowId: null, serialized: [] };

      if (propValidation.firstError && !propValidation.firstErrorRowId) {
        nextFieldErrors.payloadProperties = propValidation.firstError;
      }

      if (
        nextFieldErrors.name ||
        nextFieldErrors.url ||
        nextFieldErrors.recipients ||
        nextFieldErrors.events ||
        headerValidation.firstError ||
        propValidation.firstError
      ) {
        if (mode === 'save') {
          setFieldErrors(nextFieldErrors);
        } else {
          setFieldErrors((prev) => ({
            ...prev,
            ...nextFieldErrors,
            payloadProperties: nextFieldErrors.payloadProperties,
          }));
        }
        setHeaderRowErrors(headerValidation.rowErrors);
        setPropertyRowErrors(propValidation.rowErrors);
        if (nextFieldErrors.name) {
          cancelPendingFieldFocus();
          focusFieldById('notif-channel-name');
          return {
            error: nextFieldErrors.name,
            effectiveRecipients,
            serializedHeaders: [],
            serializedProperties: [],
          };
        }
        if (nextFieldErrors.url) {
          if (kind === 'generic_webhook') {
            requestFieldFocus('notif-channel-url', 'settings');
          } else {
            cancelPendingFieldFocus();
            focusFieldById('notif-channel-url');
          }
          return {
            error: nextFieldErrors.url,
            effectiveRecipients,
            serializedHeaders: [],
            serializedProperties: [],
          };
        }
        if (nextFieldErrors.recipients) {
          cancelPendingFieldFocus();
          focusFieldById('notif-channel-recipients');
          return {
            error: nextFieldErrors.recipients,
            effectiveRecipients,
            serializedHeaders: [],
            serializedProperties: [],
          };
        }
        if (headerValidation.firstError) {
          if (headerValidation.firstErrorFieldId) {
            requestFieldFocus(headerValidation.firstErrorFieldId, 'settings');
          } else if (kind === 'generic_webhook') {
            setWebhookEditorTab('settings');
          }
          return {
            error: headerValidation.firstError,
            effectiveRecipients,
            serializedHeaders: [],
            serializedProperties: [],
          };
        }
        if (nextFieldErrors.events) {
          const firstEventId = `notif-event-${PRIMARY_EVENT_OPTIONS[0]!.kind}`;
          if (kind === 'generic_webhook') {
            requestFieldFocus(firstEventId, 'settings');
          } else {
            cancelPendingFieldFocus();
            if (!focusFirstCheckbox(eventsGroupRef.current)) {
              focusFieldById(firstEventId);
            }
          }
          return {
            error: nextFieldErrors.events,
            effectiveRecipients,
            serializedHeaders: [],
            serializedProperties: [],
          };
        }
        requestFieldFocus(
          propValidation.firstErrorRowId
            ? `notif-prop-key-${propValidation.firstErrorRowId}`
            : 'notif-add-payload-property',
          'body',
        );
        return {
          error: propValidation.firstError!,
          effectiveRecipients,
          serializedHeaders: [],
          serializedProperties: [],
        };
      }
      if (mode === 'save') {
        setFieldErrors({});
      } else {
        setFieldErrors((prev) => ({
          ...prev,
          url: undefined,
          recipients: undefined,
          payloadProperties: undefined,
        }));
      }
      setHeaderRowErrors({});
      setPropertyRowErrors({});
      return {
        error: null,
        effectiveRecipients,
        serializedHeaders: headerValidation.serialized,
        serializedProperties: propValidation.serialized,
      };
    },
    [
      kind,
      name,
      url,
      recipients,
      recipientDraft,
      commitRecipientDraft,
      customHeaders,
      payloadMode,
      payloadProperties,
      selectedEvents.length,
      requestFieldFocus,
      cancelPendingFieldFocus,
    ],
  );

  const saveChannelAsync = useCallback(async () => {
    setFormFeedback(null);

    const {
      error: validationError,
      effectiveRecipients,
      serializedHeaders,
      serializedProperties,
    } = validateChannelFields();
    if (validationError) {
      throw new Error(validationError);
    }

    const trimmedName = name.trim();
    const trimmedUrl = kind === 'email' ? '' : url.trim();
    const effectiveSecretId =
      kind === 'generic_webhook' && trimmedSecretId ? trimmedSecretId : null;

    if (editingId) {
      await updateChannel.mutateAsync({
        id: editingId,
        body: {
          name: trimmedName,
          kind,
          url: trimmedUrl,
          recipients: kind === 'email' ? effectiveRecipients : [],
          events: selectedEvents,
          pipeline_ids: selectedPipelineIds,
          environments: selectedEnvironments,
          enabled,
          secret_id: effectiveSecretId,
          custom_headers: kind === 'generic_webhook' ? serializedHeaders : [],
          payload_properties: kind === 'generic_webhook' ? serializedProperties : [],
        },
      });
      setFormFeedback({ kind: 'ok', text: `Updated alert channel "${trimmedName}".` });
      resetFormFields();
    } else {
      await createChannel.mutateAsync({
        name: trimmedName,
        kind,
        url: trimmedUrl,
        recipients: kind === 'email' ? effectiveRecipients : [],
        events: selectedEvents,
        pipeline_ids: selectedPipelineIds,
        environments: selectedEnvironments,
        enabled,
        secret_id: effectiveSecretId,
        custom_headers: kind === 'generic_webhook' ? serializedHeaders : [],
        payload_properties: kind === 'generic_webhook' ? serializedProperties : [],
      });
      setFormFeedback({ kind: 'ok', text: `Saved alert channel "${trimmedName}".` });
      resetFormFields();
    }
  }, [
    validateChannelFields,
    name,
    url,
    selectedEvents,
    kind,
    trimmedSecretId,
    editingId,
    updateChannel,
    selectedPipelineIds,
    selectedEnvironments,
    enabled,
    createChannel,
    resetFormFields,
  ]);

  const saveChannelRef = useRef(saveChannelAsync);
  const discardChannelRef = useRef(resetFormToNewRaw);

  useEffect(() => {
    saveChannelRef.current = saveChannelAsync;
    discardChannelRef.current = resetFormToNewRaw;
  }, [saveChannelAsync, resetFormToNewRaw]);

  const channelLabel = editBaseline?.name ?? (name.trim() || 'this alert channel');

  useEffect(() => {
    if (!onRegisterDirtyGuard) return;
    if (!isDirty) {
      onRegisterDirtyGuard(null);
      return;
    }
    onRegisterDirtyGuard({
      title: editingId ? 'Unsaved alert channel changes' : 'Unsaved alert channel',
      description: editingId ? (
        <>
          You have unsaved edits on <strong>{channelLabel}</strong>. Save them, discard them, or
          stay on this channel?
        </>
      ) : (
        <>
          You have unsaved details for <strong>{channelLabel}</strong>. Save them, discard them, or
          stay on this form?
        </>
      ),
      saveLabel: 'Save & continue',
      canSave,
      saveDisabledReason,
      discard: () => discardChannelRef.current(),
      save: () => saveChannelRef.current(),
    });
    return () => onRegisterDirtyGuard(null);
  }, [isDirty, onRegisterDirtyGuard, editingId, channelLabel, canSave, saveDisabledReason]);

  const toggleEvent = (eventKind: RealtimeEventKind) => {
    setFieldErrors((prev) => (prev.events ? { ...prev, events: undefined } : prev));
    setSelectedEvents((prev) =>
      prev.includes(eventKind) ? prev.filter((item) => item !== eventKind) : [...prev, eventKind],
    );
  };

  const toggleEnvironment = (env: PolicyEnvironment) => {
    setSelectedEnvironments((prev) =>
      prev.includes(env) ? prev.filter((item) => item !== env) : [...prev, env],
    );
  };

  const togglePipelineId = (pipelineId: string) => {
    setSelectedPipelineIds((prev) =>
      prev.includes(pipelineId)
        ? prev.filter((item) => item !== pipelineId)
        : [...prev, pipelineId],
    );
  };

  const isSaving = createChannel.isPending || updateChannel.isPending;

  const handleSubmit = async (ev: SubmitEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (isSaving || testChannelDraft.isPending) {
      return;
    }
    setFormFeedback(null);
    if (validateChannelFields().error) {
      return;
    }
    try {
      await saveChannelAsync();
    } catch (err) {
      setFormFeedback({ kind: 'err', text: errorMessage(err) });
    }
  };

  const handleSendDraftTest = async () => {
    setFormFeedback(null);
    const {
      error: validationError,
      effectiveRecipients,
      serializedHeaders,
      serializedProperties,
    } = validateChannelFields('draft_test');
    if (validationError) {
      return;
    }
    const trimmedUrl = url.trim();
    try {
      const res = await testChannelDraft.mutateAsync({
        name: name.trim(),
        kind,
        url: kind === 'email' ? '' : trimmedUrl,
        recipients: kind === 'email' ? effectiveRecipients : [],
        events: selectedEvents,
        secret_id: kind === 'generic_webhook' && trimmedSecretId ? trimmedSecretId : null,
        channel_id: editingId ?? null,
        custom_headers: kind === 'generic_webhook' ? serializedHeaders : [],
        payload_properties: kind === 'generic_webhook' ? serializedProperties : [],
      });
      setFormFeedback(formatDraftChannelTestFeedback(res));
    } catch (err) {
      setFormFeedback({ kind: 'err', text: errorMessage(err) });
    }
  };

  const addCustomHeaderRow = () => {
    if (customHeaders.length >= MAX_CUSTOM_HEADERS) return;
    const id = `hdr-${nextDraftRowIdRef.current++}`;
    setCustomHeaders((prev) => [
      ...prev,
      { id, name: '', mode: 'plain', value: '', secretId: '', valuePrefix: '' },
    ]);
  };

  const updateCustomHeaderRow = (rowId: string, patch: Partial<Omit<CustomHeaderDraft, 'id'>>) => {
    setCustomHeaders((prev) => prev.map((row) => (row.id === rowId ? { ...row, ...patch } : row)));
    setHeaderRowErrors((prev) => {
      if (!prev[rowId]) return prev;
      const next = { ...prev };
      delete next[rowId];
      return next;
    });
  };

  const removeCustomHeaderRow = (rowId: string) => {
    const idx = customHeaders.findIndex((row) => row.id === rowId);
    const nextRow = idx >= 0 ? customHeaders[idx + 1] : undefined;
    const prevRow = idx > 0 ? customHeaders[idx - 1] : undefined;
    const candidates: string[] = [];
    if (nextRow) candidates.push(`hdr:${nextRow.id}`);
    if (prevRow) candidates.push(`hdr:${prevRow.id}`);
    candidates.push('hdr:add');
    webhookRowFocusHandoff.requestFocus(candidates, { waitForRemoval: [`hdr:${rowId}`] });

    setCustomHeaders((prev) => prev.filter((row) => row.id !== rowId));
    setHeaderRowErrors((prev) => {
      if (!prev[rowId]) return prev;
      const next = { ...prev };
      delete next[rowId];
      return next;
    });
  };

  const addPayloadPropertyRow = (initialKey = '', initialValue = '') => {
    if (payloadProperties.length >= MAX_PAYLOAD_PROPERTIES) return;
    const id = `prop-${nextDraftRowIdRef.current++}`;
    setPayloadProperties((prev) => [...prev, { id, key: initialKey, valueTemplate: initialValue }]);
    setFieldErrors((prev) =>
      prev.payloadProperties ? { ...prev, payloadProperties: undefined } : prev,
    );
    return id;
  };

  const updatePayloadPropertyRow = (
    rowId: string,
    patch: Partial<Omit<PayloadPropertyDraft, 'id'>>,
  ) => {
    setPayloadProperties((prev) =>
      prev.map((row) => (row.id === rowId ? { ...row, ...patch } : row)),
    );
    setPropertyRowErrors((prev) => {
      if (!prev[rowId]) return prev;
      const next = { ...prev };
      delete next[rowId];
      return next;
    });
  };

  const removePayloadPropertyRow = (rowId: string) => {
    const idx = payloadProperties.findIndex((row) => row.id === rowId);
    const nextRow = idx >= 0 ? payloadProperties[idx + 1] : undefined;
    const prevRow = idx > 0 ? payloadProperties[idx - 1] : undefined;
    const candidates: string[] = [];
    if (nextRow) candidates.push(`prop:${nextRow.id}`);
    if (prevRow) candidates.push(`prop:${prevRow.id}`);
    candidates.push('prop:add');
    webhookRowFocusHandoff.requestFocus(candidates, { waitForRemoval: [`prop:${rowId}`] });

    if (lastFocusedPropInputRef.current.rowId === rowId) {
      lastFocusedPropInputRef.current = { rowId: '', input: null };
    }
    setPayloadProperties((prev) => prev.filter((row) => row.id !== rowId));
    setPropertyRowErrors((prev) => {
      if (!prev[rowId]) return prev;
      const next = { ...prev };
      delete next[rowId];
      return next;
    });
  };

  const handleInsertVariableChip = (variableName: string) => {
    const token = `{${variableName}}`;
    const target = lastFocusedPropInputRef.current;
    const targetRowIndex = payloadProperties.findIndex((p) => p.id === target.rowId);
    const resolvedIndex = targetRowIndex >= 0 ? targetRowIndex : 0;
    const targetRow = payloadProperties[resolvedIndex];
    if (!targetRow) {
      const createdId = addPayloadPropertyRow(variableName, token);
      if (createdId) {
        requestFieldFocus(`notif-prop-val-${createdId}`, 'body');
        setVariableChipStatus(`Added property "${variableName}" with ${token}.`);
      }
      return;
    }
    const rowLabel = targetRow.key.trim() || `property ${resolvedIndex + 1}`;
    const input = target.rowId === targetRow.id && target.input?.isConnected ? target.input : null;
    if (
      input &&
      typeof input.selectionStart === 'number' &&
      typeof input.selectionEnd === 'number'
    ) {
      const start = input.selectionStart;
      const end = input.selectionEnd;
      const nextVal =
        targetRow.valueTemplate.slice(0, start) + token + targetRow.valueTemplate.slice(end);
      updatePayloadPropertyRow(targetRow.id, { valueTemplate: nextVal });
      setVariableChipStatus(`Inserted ${token} into ${rowLabel}.`);
      requestAnimationFrame(() => {
        if (!input.isConnected) return;
        input.focus();
        const cursor = start + token.length;
        input.setSelectionRange(cursor, cursor);
      });
    } else {
      updatePayloadPropertyRow(targetRow.id, {
        valueTemplate: `${targetRow.valueTemplate}${token}`,
      });
      requestFieldFocus(`notif-prop-val-${targetRow.id}`, 'body');
      setVariableChipStatus(`Inserted ${token} into ${rowLabel}.`);
    }
  };

  const liveJsonPreview = useMemo(() => {
    if (payloadMode === 'default' || payloadProperties.length === 0) {
      return JSON.stringify(
        {
          delivery_id: SAMPLE_WEBHOOK_EVENT_VALUES.delivery_id,
          event_id: SAMPLE_WEBHOOK_EVENT_VALUES.event_id,
          event_kind: SAMPLE_WEBHOOK_EVENT_VALUES.event_kind,
          severity: SAMPLE_WEBHOOK_EVENT_VALUES.severity,
          occurred_at: SAMPLE_WEBHOOK_EVENT_VALUES.occurred_at,
          screen: SAMPLE_WEBHOOK_EVENT_VALUES.screen,
          console_path: SAMPLE_WEBHOOK_EVENT_VALUES.console_path,
          actor_username: SAMPLE_WEBHOOK_EVENT_VALUES.actor_username,
          actor_role: SAMPLE_WEBHOOK_EVENT_VALUES.actor_role,
          resource_kind: SAMPLE_WEBHOOK_EVENT_VALUES.resource_kind,
          resource_id: SAMPLE_WEBHOOK_EVENT_VALUES.resource_id,
          parent_id: SAMPLE_WEBHOOK_EVENT_VALUES.parent_id,
          summary: SAMPLE_WEBHOOK_EVENT_VALUES.summary,
          is_test: false,
        },
        null,
        2,
      );
    }
    const obj: Record<string, string> = {};
    for (const prop of payloadProperties) {
      const key = prop.key.trim();
      if (!key) continue;
      obj[key] = renderWebhookTemplatePreview(prop.valueTemplate);
    }
    return JSON.stringify(obj, null, 2);
  }, [payloadMode, payloadProperties]);

  const handleToggleEnabled = async (channel: NotificationChannel) => {
    await runToggleChannel(channel.id, async () => {
      setChannelFeedback(null);
      const nextEnabled = !channel.enabled;
      try {
        await updateChannel.mutateAsync({
          id: channel.id,
          body: { enabled: nextEnabled },
        });
        if (editingId === channel.id) {
          setEnabled(nextEnabled);
          setEditBaseline((prev) => (prev ? { ...prev, enabled: nextEnabled } : prev));
        }
        setChannelFeedback({
          kind: 'ok',
          text: `${channel.name} ${nextEnabled ? 'enabled' : 'paused'}.`,
        });
      } catch (err) {
        setChannelFeedback({ kind: 'err', text: errorMessage(err) });
      }
    });
  };

  const handleSendTest = async (channel: NotificationChannel) => {
    await runTestChannel(channel.id, async () => {
      setChannelFeedback(null);
      try {
        const delivery = await testChannel.mutateAsync(channel.id);
        if (delivery.status === 'delivered') {
          const protocol = channel.kind === 'email' ? 'SMTP' : 'HTTP';
          const fallbackCode = channel.kind === 'email' ? 250 : 200;
          setChannelFeedback({
            kind: 'ok',
            text: `Test notification delivered to "${channel.name}" (${protocol} ${delivery.http_status ?? fallbackCode}).`,
          });
        } else {
          setChannelFeedback({
            kind: 'err',
            text: `Test notification to "${channel.name}" ${delivery.status}${delivery.error_detail ? `: ${delivery.error_detail}` : ''}.`,
          });
        }
      } catch (err) {
        setChannelFeedback({ kind: 'err', text: errorMessage(err) });
      }
    });
  };

  const handleDelete = async (channel: NotificationChannel) => {
    await runDeleteChannel(channel.id, async () => {
      setChannelFeedback(null);
      try {
        await deleteChannel.mutateAsync(channel.id);
        if (editingId === channel.id) {
          resetFormToNewRaw();
        }
        if (deliveryChannelFilter === channel.id) {
          setDeliveryChannelFilter('');
        }
        setConfirmDeleteId((prev) => (prev === channel.id ? null : prev));
        setChannelFeedback({ kind: 'ok', text: `Deleted alert channel "${channel.name}".` });
      } catch (err) {
        setChannelFeedback({ kind: 'err', text: errorMessage(err) });
        throw err;
      }
    });
  };

  const handleRetryDelivery = async (delivery: NotificationDelivery) => {
    await runRetryDelivery(delivery.id, async () => {
      setDeliveryFeedback(null);
      try {
        const replayed = await retryDelivery.mutateAsync(delivery.id);
        if (replayed.status === 'delivered') {
          const protocol = replayed.channel_kind === 'email' ? 'SMTP' : 'HTTP';
          const fallbackCode = replayed.channel_kind === 'email' ? 250 : 200;
          setDeliveryFeedback({
            kind: 'ok',
            text: `Replayed delivery to "${replayed.channel_name}" (${protocol} ${replayed.http_status ?? fallbackCode}).`,
          });
        } else {
          setDeliveryFeedback({
            kind: 'err',
            text: `Replay to "${replayed.channel_name}" ${replayed.status}${replayed.error_detail ? `: ${replayed.error_detail}` : ''}.`,
          });
        }
        setExpandedDeliveryId(replayed.id);
      } catch (err) {
        setDeliveryFeedback({ kind: 'err', text: errorMessage(err) });
      }
    });
  };

  const renderWebhookEndpointUrlField = (placeholder: string) => (
    <FormField
      id="notif-channel-url"
      label="Endpoint URL"
      labelClassName="block text-xs font-semibold text-slate-700"
      hint={
        isWebhookEndpointLocked ? (
          <>
            Endpoint URL requires <code className="font-mono">keys:manage</code> (Admin role) while
            a signing or header secret is bound.
          </>
        ) : (
          <>
            Must use <code className="font-mono">https://</code>. Loopback, link-local, metadata,
            and private IPs are blocked by server policy.
          </>
        )
      }
      error={fieldErrors.url}
      className="space-y-1.5"
    >
      {(controlProps) => (
        <div className="relative">
          <TextInput
            {...controlProps}
            type="url"
            disabled={isWebhookEndpointLocked}
            value={url}
            onChange={(ev) => {
              setUrl(ev.target.value);
              if (fieldErrors.url) {
                setFieldErrors((prev) => ({ ...prev, url: undefined }));
              }
            }}
            className={`w-full rounded-lg px-3 py-2 text-xs ${
              isWebhookEndpointLocked ? 'pr-8 bg-slate-100 text-slate-500 cursor-not-allowed' : ''
            }`}
            placeholder={placeholder}
            required
          />
          {isWebhookEndpointLocked && (
            <Lock
              className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500"
              aria-hidden="true"
            />
          )}
        </div>
      )}
    </FormField>
  );

  return (
    <div className="space-y-5">
      {/* Workspace SMTP Relay status strip */}
      <section
        aria-label="Workspace SMTP relay"
        className="rounded-2xl border border-slate-200 bg-white px-5 py-3.5 shadow-xs space-y-2.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5 min-w-0">
            <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-700">
              <Server className="h-4 w-4" aria-hidden="true" />
            </span>
            <span className="text-sm font-semibold text-slate-900">Workspace SMTP Relay</span>
            <LoadingStatus
              active={showSmtpLoading}
              className="inline-flex rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] font-medium text-slate-600"
            >
              Checking…
            </LoadingStatus>
            {showSmtpLoading ? null : showSmtpError ? (
              <div role="alert" className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-200 bg-rose-50 px-2.5 py-0.5 text-[11px] font-semibold text-rose-800">
                  <TriangleExclamationPoint className="h-3 w-3" aria-hidden="true" />
                  Could not load SMTP relay
                </span>
                <ActionButton
                  tone="outlined-danger"
                  pending={smtpQuery.isFetching}
                  pendingLabel="Retrying…"
                  onClick={() => {
                    armSmtpRetryFocusRestore();
                    void smtpQuery.refetch();
                  }}
                  size="sm"
                  className="shrink-0"
                >
                  Retry
                </ActionButton>
              </div>
            ) : smtpSettings?.configured ? (
              <>
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-800">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
                  Configured
                </span>
                <span className="rounded-md bg-slate-100 px-2.5 py-1 font-mono text-xs text-slate-700 break-all">
                  {smtpSettings.host}:{smtpSettings.port} ({smtpTlsModeLabel(smtpSettings.tls_mode)}
                  ) · {smtpSettings.from_address}
                </span>
              </>
            ) : (
              <>
                <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-900">
                  <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden="true" />
                  Not configured
                </span>
                <span className="text-xs text-slate-600">
                  Configure a workspace SMTP relay to dispatch outbound email alerts.
                </span>
              </>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {smtpSettings?.configured && (
              <ActionButton
                tone="outlined"
                icon={<Send className="h-3.5 w-3.5" aria-hidden="true" />}
                pending={testSmtpSettings.isPending && !smtpDialogOpen}
                pendingLabel="Testing…"
                disabled={
                  showSmtpLoading || showSmtpError || (testSmtpSettings.isPending && smtpDialogOpen)
                }
                onClick={() => void handleTestSavedSmtp()}
                size="sm"
                className="shrink-0"
              >
                Test SMTP
              </ActionButton>
            )}
            <OutlinedButton
              ref={configureSmtpButtonRef}
              onClick={openSmtpDialog}
              disabled={showSmtpLoading || showSmtpError}
              disabledReason={
                showSmtpError
                  ? 'Retry loading workspace SMTP relay settings before configuring'
                  : showSmtpLoading
                    ? 'Waiting for workspace SMTP relay settings to load'
                    : undefined
              }
              className="shrink-0"
            >
              Configure SMTP
            </OutlinedButton>
          </div>
        </div>

        <LiveStatusRegion
          message={smtpFeedback?.text ?? null}
          tone={smtpFeedback?.kind === 'err' ? 'error' : 'success'}
          className="text-xs"
          onDismiss={() => setSmtpFeedback(null)}
        />
      </section>

      {/* Main 12-column configuration split */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Left 7 columns: Configured Channels */}
        <section
          aria-label="Configured alert channels"
          className="lg:col-span-7 rounded-2xl border border-slate-200 bg-white p-5 space-y-4 shadow-xs"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <Heading
                level="section"
                ref={configuredChannelsHeadingRef}
                tabIndex={-1}
                className="focus-ring-visible"
              >
                Configured Channels
              </Heading>
              <p className="text-xs text-slate-600 mt-0.5">
                Outbound email, Slack, and HTTPS webhook targets dispatched even when no browser is
                open.
              </p>
            </div>
            <OutlinedButton onClick={resetFormToNew}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Add channel
            </OutlinedButton>
          </div>

          <LiveStatusRegion
            message={channelFeedback?.text ?? null}
            tone={channelFeedback?.kind === 'err' ? 'error' : 'success'}
            className="text-xs"
            onDismiss={() => setChannelFeedback(null)}
          />

          <AsyncSection
            isLoading={channelsQuery.isLoading}
            error={channelsQuery.isError ? channelsQuery.error : undefined}
            isEmpty={channels.length === 0}
            onRetry={() => void channelsQuery.refetch()}
            isRetrying={channelsQuery.isFetching}
            loadingLabel="Loading alert channels…"
            loadingVariant="list"
            loadingCount={3}
            errorTitle="Could not load alert channels"
            empty={
              <EmptyState
                icon={Bell}
                title="No alert channels yet"
                description="Add an email alert channel, Slack incoming webhook, or HMAC-signed HTTPS endpoint on the right to receive real-time run failure, schema drift, and approval alerts."
                surface="plain"
                compact
              />
            }
          >
            <ul className="space-y-3" aria-label="Configured alert channels list">
              {channels.map((channel) => {
                const isSlack = channel.kind === 'slack_webhook';
                const isEmail = channel.kind === 'email';
                const isTesting = isTestingChannel(channel.id);
                const isToggling = isTogglingChannel(channel.id);
                const isDeleting = isDeletingChannel(channel.id);
                const isEditing = editingId === channel.id;
                const isConfirmingDelete = confirmDeleteId === channel.id;
                const isRowLockedForDelete = isConfirmingDelete || isDeleting;

                return (
                  <li
                    key={channel.id}
                    className={`rounded-xl border p-4 transition-colors ${
                      isEditing
                        ? 'border-indigo-300 bg-indigo-50/30'
                        : 'border-slate-200 bg-slate-50/40'
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${
                              isEmail
                                ? 'border-indigo-200 bg-indigo-50 text-indigo-700'
                                : 'border-slate-200 bg-white text-slate-700'
                            }`}
                          >
                            {isEmail ? (
                              <Mail className="h-3.5 w-3.5" aria-hidden="true" />
                            ) : isSlack ? (
                              <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
                            ) : (
                              <Globe className="h-3.5 w-3.5" aria-hidden="true" />
                            )}
                          </span>
                          <span className="text-sm font-semibold text-slate-900 wrap-break-word">
                            {channel.name}
                          </span>
                          {isEditing && (
                            <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-800">
                              Editing
                            </span>
                          )}
                          <span className="rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700">
                            {channelKindLabel(channel.kind)}
                          </span>
                          {!channel.enabled &&
                            channel.auto_paused_reason === 'scoped_pipeline_deleted' && (
                              <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-900">
                                <TriangleExclamationPoint
                                  className="h-3 w-3 shrink-0"
                                  aria-hidden="true"
                                />
                                Auto-paused: scoped pipeline deleted
                              </span>
                            )}
                          {channel.secret_id && (
                            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
                              <Lock className="h-3 w-3" aria-hidden="true" />
                              HMAC-SHA256 signed
                            </span>
                          )}
                          {(channel.custom_headers?.length ?? 0) > 0 && (
                            <span className="rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700">
                              {channel.custom_headers!.length}{' '}
                              {channel.custom_headers!.length === 1
                                ? 'custom header'
                                : 'custom headers'}
                            </span>
                          )}
                          {(channel.payload_properties?.length ?? 0) > 0 && (
                            <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-800">
                              Custom JSON ({channel.payload_properties!.length})
                            </span>
                          )}
                        </div>

                        <div className="font-mono text-xs text-slate-600 break-all">
                          {isEmail
                            ? (channel.recipients ?? []).join(', ')
                            : maskUrlForDisplay(channel.url)}
                        </div>

                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {channel.events.map((ev) => {
                            const isBreakingDrift = ev === 'schema_drift_breaking';
                            return (
                              <span
                                key={ev}
                                className={
                                  isBreakingDrift
                                    ? 'inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-900'
                                    : 'rounded-md bg-white border border-slate-200 px-2 py-0.5 text-[11px] font-medium text-slate-700'
                                }
                              >
                                {isBreakingDrift && (
                                  <TriangleExclamationPoint
                                    className="h-3 w-3 shrink-0"
                                    aria-hidden="true"
                                  />
                                )}
                                {eventKindLabel(ev)}
                              </span>
                            );
                          })}
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600">
                            <Funnel className="h-3 w-3" aria-hidden="true" />
                            Scope:
                          </span>
                          {(channel.environments?.length ?? 0) === 0 &&
                          (channel.pipeline_ids?.length ?? 0) === 0 ? (
                            <span className="rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                              All pipelines &amp; environments
                            </span>
                          ) : (
                            <>
                              {(channel.environments ?? []).map((env) => (
                                <span
                                  key={env}
                                  className={`rounded-full border px-2 py-0.5 font-mono text-[11px] font-medium ${
                                    env === 'prod-analytics'
                                      ? 'border-indigo-200 bg-indigo-50 text-indigo-800'
                                      : 'border-sky-200 bg-sky-50 text-sky-800'
                                  }`}
                                >
                                  {environmentLabel(env)}
                                </span>
                              ))}
                              {(channel.pipeline_ids ?? []).map((pid) => {
                                const resolvedName = pipelineNameById.get(pid);
                                if (resolvedName) {
                                  return (
                                    <span
                                      key={pid}
                                      className="rounded-full border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-800"
                                    >
                                      {resolvedName}
                                    </span>
                                  );
                                }
                                const shortId = pid.slice(0, 8);
                                if (canReadCatalog && pipelinesQuery.isSuccess) {
                                  return (
                                    <span
                                      key={pid}
                                      className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-900"
                                    >
                                      <TriangleExclamationPoint
                                        className="h-3 w-3 shrink-0"
                                        aria-hidden="true"
                                      />
                                      <span>
                                        Deleted pipeline (
                                        <span className="font-mono">{shortId}</span>)
                                      </span>
                                    </span>
                                  );
                                }
                                return (
                                  <span
                                    key={pid}
                                    className="rounded-full border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-800"
                                  >
                                    Scoped pipeline (<span className="font-mono">{shortId}</span>)
                                  </span>
                                );
                              })}
                            </>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <Switch
                          size="md"
                          checked={channel.enabled}
                          aria-label={`Enable ${channel.name}`}
                          pending={isToggling}
                          disabled={isRowLockedForDelete}
                          onClick={() => void handleToggleEnabled(channel)}
                        />
                      </div>
                    </div>

                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200/80 pt-3">
                      <span className="text-[11px] text-slate-500">
                        {channel.enabled ? 'Active' : 'Paused'} · Updated{' '}
                        {formatTimestamp(channel.updated_at)}
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <ActionButton
                          tone="outlined"
                          aria-label={`Send test for ${channel.name}`}
                          pendingAriaLabel={`Sending… test for ${channel.name}`}
                          icon={<Send className="h-3 w-3" aria-hidden="true" />}
                          pending={isTesting}
                          pendingLabel="Sending…"
                          disabled={isRowLockedForDelete}
                          size="sm"
                          onClick={() => void handleSendTest(channel)}
                        >
                          Send test
                        </ActionButton>
                        <OutlinedButton
                          aria-label={`Edit ${channel.name}`}
                          size="sm"
                          disabled={isRowLockedForDelete}
                          onClick={() => loadChannelForEdit(channel)}
                        >
                          <PenLine className="h-3 w-3" aria-hidden="true" />
                          Edit
                        </OutlinedButton>
                        <InlineConfirmAction
                          confirming={isConfirmingDelete}
                          onConfirmingChange={(next) =>
                            setConfirmDeleteId(next ? channel.id : null)
                          }
                          triggerLabel="Delete"
                          triggerIcon={
                            <Trash className="h-3 w-3 text-rose-600" aria-hidden="true" />
                          }
                          triggerDisabled={isTesting || isToggling || isDeleting}
                          confirmLabel="Confirm delete"
                          confirmPendingLabel="Deleting…"
                          cancelLabel="Cancel"
                          confirmGroupLabel={`Confirm delete ${channel.name}`}
                          pending={isDeleting}
                          onConfirm={() => handleDelete(channel)}
                          fallbackFocusRef={configuredChannelsHeadingRef}
                          triggerClassName="inline-flex items-center gap-1 rounded-lg border border-outline bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                          confirmClassName="rounded-lg bg-rose-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
                          cancelClassName="rounded-lg border border-outline bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                          confirmGroupClassName="inline-flex items-center gap-1"
                        />
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </AsyncSection>
        </section>

        {/* Right 5 columns: New / Edit Alert Channel Form */}
        <section
          aria-label={editingId ? 'Edit alert channel' : 'New alert channel'}
          className="lg:col-span-5 rounded-2xl border border-slate-200 bg-white p-5 space-y-4 shadow-xs"
        >
          <div className="flex items-start justify-between gap-2">
            <div>
              <Heading level="section">
                {editingId ? 'Edit Alert Channel' : 'New Alert Channel'}
              </Heading>
              <p className="text-xs text-slate-600 mt-0.5">
                Route governance alerts to email, Slack, or HTTPS webhooks with SSRF protection and
                metadata-only payloads.
              </p>
            </div>
            {editingId && (
              <OutlinedButton size="sm" onClick={resetFormToNew}>
                Cancel edit
              </OutlinedButton>
            )}
          </div>

          <form onSubmit={(ev) => void handleSubmit(ev)} className="space-y-4" noValidate>
            {/* Kind segmented control */}
            <fieldset className="space-y-1.5">
              <legend className="text-xs font-semibold text-slate-700">Target type</legend>
              <div className="grid grid-cols-3 gap-1 rounded-xl bg-slate-100 p-1">
                <SoftDisabledButton
                  type="button"
                  disabled={isWebhookEndpointLocked}
                  disabledReason={
                    isWebhookEndpointLocked
                      ? 'Changing target type requires keys:manage (Admin role) while a signing or header secret is bound'
                      : undefined
                  }
                  aria-pressed={kind === 'slack_webhook'}
                  onClick={() => {
                    setKind('slack_webhook');
                    setFieldErrors((prev) => ({ ...prev, recipients: undefined }));
                  }}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-semibold transition-colors ${
                    kind === 'slack_webhook'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900 disabled:hover:text-slate-600 aria-disabled:hover:text-slate-600'
                  }`}
                >
                  <MessageSquare className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">Slack webhook</span>
                </SoftDisabledButton>
                <SoftDisabledButton
                  type="button"
                  disabled={isWebhookEndpointLocked}
                  disabledReason={
                    isWebhookEndpointLocked
                      ? 'Changing target type requires keys:manage (Admin role) while a signing or header secret is bound'
                      : undefined
                  }
                  aria-pressed={kind === 'generic_webhook'}
                  onClick={() => {
                    setKind('generic_webhook');
                    setFieldErrors((prev) => ({ ...prev, recipients: undefined }));
                  }}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-semibold transition-colors ${
                    kind === 'generic_webhook'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900 disabled:hover:text-slate-600 aria-disabled:hover:text-slate-600'
                  }`}
                >
                  <Globe className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">Generic HTTPS</span>
                </SoftDisabledButton>
                <SoftDisabledButton
                  type="button"
                  disabled={isWebhookEndpointLocked}
                  disabledReason={
                    isWebhookEndpointLocked
                      ? 'Changing target type requires keys:manage (Admin role) while a signing or header secret is bound'
                      : undefined
                  }
                  aria-pressed={kind === 'email'}
                  onClick={() => {
                    setKind('email');
                    setFieldErrors((prev) => ({ ...prev, url: undefined }));
                  }}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-semibold transition-colors ${
                    kind === 'email'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900 disabled:hover:text-slate-600 aria-disabled:hover:text-slate-600'
                  }`}
                >
                  <Mail className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">Email</span>
                </SoftDisabledButton>
              </div>
              {isWebhookEndpointLocked && (
                <p
                  id="notif-channel-target-type-locked-reason"
                  className="text-[11px] text-slate-500"
                >
                  Target type requires <code className="font-mono">keys:manage</code> (Admin role)
                  while a signing or header secret is bound.
                </p>
              )}
            </fieldset>

            <FormField
              id="notif-channel-name"
              label="Name"
              labelClassName="block text-xs font-semibold text-slate-700"
              error={fieldErrors.name}
              className="space-y-1.5"
            >
              {(controlProps) => (
                <TextInput
                  ref={nameInputRef}
                  {...controlProps}
                  value={name}
                  onChange={(ev) => {
                    setName(ev.target.value);
                    if (fieldErrors.name) {
                      setFieldErrors((prev) => ({ ...prev, name: undefined }));
                    }
                  }}
                  className="w-full rounded-lg px-3 py-2 text-xs"
                  placeholder={
                    kind === 'slack_webhook'
                      ? 'e.g. Slack #data-platform-ops'
                      : kind === 'email'
                        ? 'e.g. Prod Ops Distribution List'
                        : 'e.g. PagerDuty Security Webhook'
                  }
                  required
                />
              )}
            </FormField>

            {kind === 'generic_webhook' ? (
              <div className="space-y-3">
                {customHeaders.length > 0 && (
                  <p className="text-xs text-slate-600">
                    {customHeaders.length}{' '}
                    {customHeaders.length === 1
                      ? 'custom header configured'
                      : 'custom headers configured'}{' '}
                    —{' '}
                    <button
                      type="button"
                      onClick={() => handleWebhookTabChange('settings')}
                      className="font-semibold text-indigo-700 hover:underline focus-ring-visible rounded-xs"
                    >
                      Settings &amp; Headers
                    </button>
                  </p>
                )}

                <Tabs
                  variant="segmented"
                  tabs={GENERIC_WEBHOOK_TABS}
                  activeTab={webhookEditorTab}
                  onTabChange={handleWebhookTabChange}
                  ariaLabel="Generic HTTPS webhook configuration"
                  tabListClassName="grid w-full grid-cols-2 rounded-xl border border-slate-200 bg-slate-100/90 p-1"
                  panelClassName="space-y-4 pt-1"
                  renderPanel={(activeTab) =>
                    activeTab === 'settings' ? (
                      <>
                        {renderWebhookEndpointUrlField('https://hooks.example.com/unbak-alerts')}

                        {canReadKeys ? (
                          <div className="space-y-1.5">
                            <div className="flex items-center justify-between gap-2">
                              <label
                                htmlFor="notif-channel-secret"
                                className="block text-xs font-semibold text-slate-700"
                              >
                                Signing secret (HMAC-SHA256)
                              </label>
                              <OutlinedButton
                                disabled={!canManageKeys}
                                onClick={() => setCreateSecretTarget('webhook')}
                                title={
                                  canManageKeys
                                    ? 'Create a new envelope-encrypted webhook signing secret'
                                    : 'Creating secrets requires keys:manage (Admin role)'
                                }
                                className="shrink-0 whitespace-nowrap"
                              >
                                + New Secret
                              </OutlinedButton>
                            </div>
                            <QueryBackedSelect
                              id="notif-channel-secret"
                              isLoading={keysQuery.isLoading}
                              error={keysQuery.error}
                              isFetching={keysQuery.isFetching}
                              onRetry={() => void keysQuery.refetch()}
                              loadingLabel="Loading signing secrets…"
                              errorTitle="Could not load signing secrets"
                              fallbackContent={
                                trimmedSecretId !== '' ? (
                                  <TextInput
                                    id="notif-channel-secret"
                                    type="text"
                                    disabled={isWebhookSecretLocked}
                                    value={secretId}
                                    onChange={(ev) => setSecretId(ev.target.value)}
                                    placeholder="e.g. 00000000-0000-4000-8013-000000000001"
                                    className={`w-full rounded-lg px-3 py-2 text-xs font-mono ${
                                      isWebhookSecretLocked
                                        ? 'bg-slate-100 text-slate-500 cursor-not-allowed'
                                        : ''
                                    }`}
                                  />
                                ) : undefined
                              }
                              disabled={isWebhookSecretLocked}
                              value={secretId}
                              onChange={(ev) => setSecretId(ev.target.value)}
                              className={`w-full rounded-lg px-3 py-2 text-xs ${
                                isWebhookSecretLocked
                                  ? 'bg-slate-100 text-slate-500 cursor-not-allowed'
                                  : ''
                              }`}
                            >
                              <option value="">None (unsigned)</option>
                              {webhookSigningSecrets.map((sec) => (
                                <option key={sec.id} value={sec.id}>
                                  {sec.name} (v{sec.version})
                                </option>
                              ))}
                              {!hasSelectedSecretInList && (
                                <option value={trimmedSecretId}>
                                  {legacySelectedSecret
                                    ? `${legacySelectedSecret.name} (${formatSecretPurposeLabel(legacySelectedSecret.purpose)})`
                                    : trimmedSecretId}
                                </option>
                              )}
                            </QueryBackedSelect>
                            <p className="text-[11px] text-slate-500">
                              {isWebhookSecretLocked ? (
                                <>
                                  Attaching or changing a signing secret requires{' '}
                                  <code className="font-mono">keys:manage</code> (Admin role).
                                </>
                              ) : (
                                <>
                                  Select a <code className="font-mono">webhook_signing</code>{' '}
                                  secret. Adds <code className="font-mono">X-Unbak-Timestamp</code>{' '}
                                  and <code className="font-mono">X-Unbak-Signature-256</code>{' '}
                                  headers.
                                </>
                              )}
                            </p>
                          </div>
                        ) : (
                          <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 space-y-2">
                            <label
                              htmlFor="notif-channel-secret"
                              className="block text-xs font-semibold text-slate-700"
                            >
                              Signing secret ID (optional UUID)
                            </label>
                            <ClearableTextInput
                              id="notif-channel-secret"
                              type="text"
                              disabled={isWebhookSecretLocked}
                              value={secretId}
                              onChange={(ev) => setSecretId(ev.target.value)}
                              onClear={() => setSecretId('')}
                              clearLabel="Clear signing secret ID"
                              clearButtonContent="Clear"
                              placeholder="e.g. 00000000-0000-4000-8013-000000000001"
                              containerClassName="gap-2"
                              className={`rounded-lg px-3 py-2 text-xs font-mono ${
                                isWebhookSecretLocked
                                  ? 'bg-slate-100 text-slate-500 cursor-not-allowed'
                                  : ''
                              }`}
                              clearButtonClassName="min-h-[34px] min-w-6 px-3"
                            />
                            <p className="text-[11px] text-slate-500">
                              {isWebhookSecretLocked ? (
                                <>
                                  Attaching or changing a signing secret requires{' '}
                                  <code className="font-mono text-slate-700">keys:manage</code>{' '}
                                  (Admin role).
                                </>
                              ) : (
                                <>
                                  Paste a{' '}
                                  <code className="font-mono text-slate-700">webhook_signing</code>{' '}
                                  secret UUID from an administrator. Adds{' '}
                                  <code className="font-mono text-slate-700">
                                    X-Unbak-Timestamp
                                  </code>{' '}
                                  and{' '}
                                  <code className="font-mono text-slate-700">
                                    X-Unbak-Signature-256
                                  </code>{' '}
                                  headers.
                                </>
                              )}
                            </p>
                          </div>
                        )}

                        {/* Custom HTTP Headers builder */}
                        <fieldset className="space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <legend className="text-xs font-semibold text-slate-700">
                              Custom HTTP headers (optional)
                            </legend>
                            <span className="font-mono text-[11px] text-slate-500">
                              {customHeaders.length} / {MAX_CUSTOM_HEADERS}
                            </span>
                          </div>

                          {customHeaders.length > 0 && (
                            <div className="space-y-2">
                              {customHeaders.map((headerRow, idx) => {
                                const rowErr = headerRowErrors[headerRow.id];
                                const rowErrorId = `notif-header-error-${headerRow.id}`;
                                const trimmedRowSecret = headerRow.secretId.trim();
                                const rowSecretInList =
                                  trimmedRowSecret === '' ||
                                  webhookSigningSecrets.some((sec) => sec.id === trimmedRowSecret);
                                const legacyRowSecret = !rowSecretInList
                                  ? secrets.find((sec) => sec.id === trimmedRowSecret)
                                  : undefined;
                                const isHeaderRowSecretLocked =
                                  isWebhookSecretLocked && headerRow.mode === 'secret';
                                return (
                                  <div
                                    key={headerRow.id}
                                    className={`rounded-xl border p-2.5 space-y-2 ${
                                      rowErr
                                        ? 'border-rose-300 bg-rose-50/40'
                                        : isHeaderRowSecretLocked
                                          ? 'border-slate-200 bg-slate-100/70'
                                          : 'border-slate-200 bg-slate-50/60'
                                    }`}
                                  >
                                    <div className="flex items-center gap-2">
                                      <TextInput
                                        ref={webhookRowFocusHandoff.register(`hdr:${headerRow.id}`)}
                                        id={customHeaderFieldId(headerRow.id, 'name')}
                                        aria-label={`Custom header ${idx + 1} name`}
                                        disabled={isHeaderRowSecretLocked}
                                        invalid={rowErr?.field === 'name'}
                                        aria-describedby={
                                          rowErr?.field === 'name' ? rowErrorId : undefined
                                        }
                                        value={headerRow.name}
                                        onChange={(ev) =>
                                          updateCustomHeaderRow(headerRow.id, {
                                            name: ev.target.value,
                                          })
                                        }
                                        placeholder="Header name (e.g. Authorization)"
                                        className={`min-w-0 flex-1 rounded-lg px-2.5 py-1.5 text-xs font-mono ${
                                          isHeaderRowSecretLocked ? 'cursor-not-allowed' : ''
                                        }`}
                                      />
                                      <Select
                                        aria-label={`Custom header ${idx + 1} value source`}
                                        disabled={isHeaderRowSecretLocked}
                                        value={headerRow.mode}
                                        onChange={(ev) => {
                                          const nextMode =
                                            ev.target.value === 'secret' ? 'secret' : 'plain';
                                          if (isWebhookSecretLocked && nextMode === 'secret') {
                                            return;
                                          }
                                          updateCustomHeaderRow(headerRow.id, {
                                            mode: nextMode,
                                          });
                                        }}
                                        className={`w-24 shrink-0 rounded-lg px-2 py-1.5 text-xs ${
                                          isHeaderRowSecretLocked ? 'cursor-not-allowed' : ''
                                        }`}
                                      >
                                        <option value="plain">Plain</option>
                                        <option value="secret" disabled={isWebhookSecretLocked}>
                                          Secret
                                        </option>
                                      </Select>
                                      <SoftDisabledButton
                                        type="button"
                                        disabled={isHeaderRowSecretLocked}
                                        disabledReason={
                                          isHeaderRowSecretLocked
                                            ? 'Modifying secret-backed headers requires keys:manage (Admin role)'
                                            : undefined
                                        }
                                        aria-label={`Remove header ${headerRow.name.trim() || idx + 1}`}
                                        onClick={() => removeCustomHeaderRow(headerRow.id)}
                                        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-outline bg-white text-slate-600 hover:bg-slate-100 hover:text-rose-700 disabled:hover:bg-white disabled:hover:text-slate-600 aria-disabled:hover:bg-white aria-disabled:hover:text-slate-600 focus-ring-visible"
                                      >
                                        <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                                      </SoftDisabledButton>
                                    </div>

                                    {headerRow.mode === 'plain' ? (
                                      <TextInput
                                        id={customHeaderFieldId(headerRow.id, 'value')}
                                        aria-label={`Custom header ${idx + 1} value`}
                                        invalid={rowErr?.field === 'value'}
                                        aria-describedby={
                                          rowErr?.field === 'value' ? rowErrorId : undefined
                                        }
                                        value={headerRow.value}
                                        onChange={(ev) =>
                                          updateCustomHeaderRow(headerRow.id, {
                                            value: ev.target.value,
                                          })
                                        }
                                        placeholder="Header value"
                                        className="w-full rounded-lg px-2.5 py-1.5 text-xs font-mono"
                                      />
                                    ) : (
                                      <div className="space-y-1.5">
                                        <div className="flex flex-wrap items-start gap-2">
                                          <TextInput
                                            id={customHeaderFieldId(headerRow.id, 'prefix')}
                                            aria-label={`Custom header ${idx + 1} value prefix`}
                                            disabled={isHeaderRowSecretLocked}
                                            invalid={rowErr?.field === 'prefix'}
                                            aria-describedby={
                                              rowErr?.field === 'prefix' ? rowErrorId : undefined
                                            }
                                            value={headerRow.valuePrefix}
                                            onChange={(ev) =>
                                              updateCustomHeaderRow(headerRow.id, {
                                                valuePrefix: ev.target.value,
                                              })
                                            }
                                            placeholder="Prefix (e.g. Bearer )"
                                            className={`w-36 shrink-0 rounded-lg px-2.5 py-1.5 text-xs font-mono ${
                                              isHeaderRowSecretLocked ? 'cursor-not-allowed' : ''
                                            }`}
                                          />
                                          {canReadKeys ? (
                                            <div className="min-w-0 flex-1">
                                              <QueryBackedSelect
                                                id={customHeaderFieldId(headerRow.id, 'secret')}
                                                aria-label={`Custom header ${idx + 1} secret`}
                                                isLoading={keysQuery.isLoading}
                                                error={keysQuery.error}
                                                isFetching={keysQuery.isFetching}
                                                onRetry={() => void keysQuery.refetch()}
                                                loadingLabel="Loading webhook secrets…"
                                                errorTitle="Could not load webhook secrets"
                                                disabled={isHeaderRowSecretLocked}
                                                invalid={rowErr?.field === 'secret'}
                                                aria-describedby={
                                                  rowErr?.field === 'secret'
                                                    ? rowErrorId
                                                    : undefined
                                                }
                                                fallbackContent={
                                                  trimmedRowSecret !== '' ? (
                                                    <TextInput
                                                      id={customHeaderFieldId(
                                                        headerRow.id,
                                                        'secret',
                                                      )}
                                                      aria-label={`Custom header ${idx + 1} secret`}
                                                      type="text"
                                                      disabled={isHeaderRowSecretLocked}
                                                      invalid={rowErr?.field === 'secret'}
                                                      aria-describedby={
                                                        rowErr?.field === 'secret'
                                                          ? rowErrorId
                                                          : undefined
                                                      }
                                                      value={headerRow.secretId}
                                                      onChange={(ev) =>
                                                        updateCustomHeaderRow(headerRow.id, {
                                                          secretId: ev.target.value,
                                                        })
                                                      }
                                                      placeholder="webhook_signing secret UUID"
                                                      className={`w-full rounded-lg px-2.5 py-1.5 text-xs font-mono ${
                                                        isHeaderRowSecretLocked
                                                          ? 'bg-slate-100 text-slate-500 cursor-not-allowed'
                                                          : ''
                                                      }`}
                                                    />
                                                  ) : undefined
                                                }
                                                value={headerRow.secretId}
                                                onChange={(ev) =>
                                                  updateCustomHeaderRow(headerRow.id, {
                                                    secretId: ev.target.value,
                                                  })
                                                }
                                                className={`w-full rounded-lg px-2.5 py-1.5 text-xs ${
                                                  isHeaderRowSecretLocked
                                                    ? 'bg-slate-100 text-slate-500 cursor-not-allowed'
                                                    : ''
                                                }`}
                                              >
                                                <option value="">
                                                  Select webhook_signing secret…
                                                </option>
                                                {webhookSigningSecrets.map((sec) => (
                                                  <option key={sec.id} value={sec.id}>
                                                    {sec.name} (v{sec.version})
                                                  </option>
                                                ))}
                                                {!rowSecretInList && (
                                                  <option value={trimmedRowSecret}>
                                                    {legacyRowSecret
                                                      ? `${legacyRowSecret.name} (${formatSecretPurposeLabel(legacyRowSecret.purpose)})`
                                                      : trimmedRowSecret}
                                                  </option>
                                                )}
                                              </QueryBackedSelect>
                                            </div>
                                          ) : (
                                            <TextInput
                                              id={customHeaderFieldId(headerRow.id, 'secret')}
                                              aria-label={`Custom header ${idx + 1} secret ID`}
                                              disabled={isHeaderRowSecretLocked}
                                              invalid={rowErr?.field === 'secret'}
                                              aria-describedby={
                                                rowErr?.field === 'secret' ? rowErrorId : undefined
                                              }
                                              value={headerRow.secretId}
                                              onChange={(ev) =>
                                                updateCustomHeaderRow(headerRow.id, {
                                                  secretId: ev.target.value,
                                                })
                                              }
                                              placeholder="webhook_signing secret UUID"
                                              className={`min-w-0 flex-1 rounded-lg px-2.5 py-1.5 text-xs font-mono ${
                                                isHeaderRowSecretLocked
                                                  ? 'bg-slate-100 text-slate-500 cursor-not-allowed'
                                                  : ''
                                              }`}
                                            />
                                          )}
                                        </div>
                                        {isHeaderRowSecretLocked && (
                                          <p className="text-[11px] text-slate-500">
                                            Modifying secret-backed headers requires{' '}
                                            <code className="font-mono">keys:manage</code> (Admin
                                            role).
                                          </p>
                                        )}
                                        {canManageKeys && (
                                          <div className="flex justify-end">
                                            <button
                                              type="button"
                                              onClick={() =>
                                                setCreateSecretTarget({
                                                  kind: 'custom_header',
                                                  rowId: headerRow.id,
                                                })
                                              }
                                              className="text-[11px] font-semibold text-indigo-700 hover:underline focus-ring-visible rounded-xs"
                                            >
                                              + New Secret for this header
                                            </button>
                                          </div>
                                        )}
                                      </div>
                                    )}

                                    <FieldError
                                      id={rowErrorId}
                                      error={rowErr?.message}
                                      className="mt-0 text-[11px]"
                                    />
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          <OutlinedButton
                            ref={webhookRowFocusHandoff.register('hdr:add')}
                            onClick={addCustomHeaderRow}
                            disabled={customHeaders.length >= MAX_CUSTOM_HEADERS}
                          >
                            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                            Add header
                          </OutlinedButton>
                          <p className="text-[11px] text-slate-500">
                            Reserved headers (<code className="font-mono">Host</code>,{' '}
                            <code className="font-mono">Content-Length</code>,{' '}
                            <code className="font-mono">Content-Type</code>,{' '}
                            <code className="font-mono">X-Unbak-*</code>) cannot be overridden.
                            Secret values are unwrapped only at delivery time.
                          </p>
                        </fieldset>
                      </>
                    ) : (
                      /* Message Body tab */
                      <div className="space-y-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-slate-700">
                            Payload format
                          </span>
                          <div
                            role="group"
                            aria-label="Payload format"
                            className="inline-flex rounded-lg border border-slate-200 bg-slate-100/90 p-0.5"
                          >
                            <button
                              type="button"
                              aria-pressed={payloadMode === 'default'}
                              onClick={() => {
                                setPayloadMode('default');
                                setFieldErrors((prev) =>
                                  prev.payloadProperties
                                    ? { ...prev, payloadProperties: undefined }
                                    : prev,
                                );
                              }}
                              className={`rounded-md px-3 py-1 text-xs font-semibold transition-colors focus-ring-visible ${
                                payloadMode === 'default'
                                  ? 'bg-white text-slate-900 shadow-xs ring-1 ring-slate-200/80'
                                  : 'text-slate-600 hover:text-slate-900'
                              }`}
                            >
                              Default payload
                            </button>
                            <button
                              type="button"
                              aria-pressed={payloadMode === 'custom'}
                              onClick={() => {
                                setPayloadMode('custom');
                                if (payloadProperties.length === 0) {
                                  addPayloadPropertyRow('title', '{event_kind}: {summary}');
                                }
                              }}
                              className={`rounded-md px-3 py-1 text-xs font-semibold transition-colors focus-ring-visible ${
                                payloadMode === 'custom'
                                  ? 'bg-white text-slate-900 shadow-xs ring-1 ring-slate-200/80'
                                  : 'text-slate-600 hover:text-slate-900'
                              }`}
                            >
                              Custom properties
                            </button>
                          </div>
                        </div>

                        {payloadMode === 'default' ? (
                          <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 text-xs text-slate-600 space-y-1">
                            <p className="font-medium text-slate-800">
                              Standard 14-field metadata-only JSON envelope
                            </p>
                            <p className="text-[11px] leading-relaxed">
                              Sends the default unbak event payload including{' '}
                              <code className="font-mono">event_kind</code>,{' '}
                              <code className="font-mono">severity</code>,{' '}
                              <code className="font-mono">summary</code>,{' '}
                              <code className="font-mono">console_path</code>, and delivery
                              metadata. Switch to <strong>Custom properties</strong> to map keys for
                              PagerDuty, Opsgenie, or custom incident APIs.
                            </p>
                          </div>
                        ) : (
                          <div className="space-y-3">
                            <div className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-700">
                              <div className="grid flex-1 grid-cols-12 gap-2">
                                <span className="col-span-5">JSON key</span>
                                <span className="col-span-7">Value template</span>
                              </div>
                              <span className="font-mono text-[11px] font-normal text-slate-500">
                                {payloadProperties.length} / {MAX_PAYLOAD_PROPERTIES}
                              </span>
                            </div>

                            <div className="space-y-2">
                              {payloadProperties.map((propRow, idx) => {
                                const rowErr = propertyRowErrors[propRow.id];
                                const rowErrorId = `notif-prop-error-${propRow.id}`;
                                return (
                                  <div key={propRow.id} className="space-y-1">
                                    <div className="flex items-center gap-2">
                                      <TextInput
                                        ref={webhookRowFocusHandoff.register(`prop:${propRow.id}`)}
                                        id={`notif-prop-key-${propRow.id}`}
                                        aria-label={`Property ${idx + 1} JSON key`}
                                        invalid={Boolean(rowErr)}
                                        aria-describedby={rowErr ? rowErrorId : undefined}
                                        value={propRow.key}
                                        onChange={(ev) =>
                                          updatePayloadPropertyRow(propRow.id, {
                                            key: ev.target.value,
                                          })
                                        }
                                        placeholder="title"
                                        className="w-2/5 rounded-lg px-2.5 py-1.5 text-xs font-mono"
                                      />
                                      <TextInput
                                        id={`notif-prop-val-${propRow.id}`}
                                        aria-label={`Property ${idx + 1} value template`}
                                        value={propRow.valueTemplate}
                                        onFocus={(ev) => {
                                          lastFocusedPropInputRef.current = {
                                            rowId: propRow.id,
                                            input: ev.currentTarget,
                                          };
                                        }}
                                        onChange={(ev) =>
                                          updatePayloadPropertyRow(propRow.id, {
                                            valueTemplate: ev.target.value,
                                          })
                                        }
                                        placeholder="{event_kind}: {summary}"
                                        className="min-w-0 flex-1 rounded-lg px-2.5 py-1.5 text-xs font-mono"
                                      />
                                      <button
                                        type="button"
                                        aria-label={`Remove property ${propRow.key.trim() || idx + 1}`}
                                        onClick={() => removePayloadPropertyRow(propRow.id)}
                                        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-outline bg-white text-slate-600 hover:bg-slate-100 hover:text-rose-700 focus-ring-visible"
                                      >
                                        <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                                      </button>
                                    </div>
                                    <FieldError
                                      id={rowErrorId}
                                      error={rowErr}
                                      className="mt-0 text-[11px]"
                                    />
                                  </div>
                                );
                              })}
                            </div>

                            <OutlinedButton
                              ref={webhookRowFocusHandoff.register('prop:add')}
                              id="notif-add-payload-property"
                              aria-describedby={
                                fieldErrors.payloadProperties
                                  ? 'notif-payload-properties-error'
                                  : undefined
                              }
                              onClick={() => addPayloadPropertyRow()}
                              disabled={payloadProperties.length >= MAX_PAYLOAD_PROPERTIES}
                            >
                              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                              Add property
                            </OutlinedButton>
                            <FieldError
                              id="notif-payload-properties-error"
                              error={fieldErrors.payloadProperties}
                              className="mt-0 text-[11px]"
                            />

                            {/* Available event variables */}
                            <div className="space-y-2 pt-1">
                              <span className="block text-xs font-semibold text-slate-700">
                                Available event variables
                              </span>
                              <div className="flex flex-wrap gap-1.5">
                                {PRIMARY_WEBHOOK_VARIABLES.map((varName) => (
                                  <button
                                    key={varName}
                                    type="button"
                                    onClick={() => handleInsertVariableChip(varName)}
                                    className="rounded-lg border border-indigo-200 bg-indigo-50 px-2 py-1 font-mono text-[11px] font-medium text-indigo-800 hover:bg-indigo-100 focus-ring-visible"
                                  >
                                    {`{${varName}}`}
                                  </button>
                                ))}
                              </div>
                              <InlineDisclosure
                                open={showMoreVariables}
                                onOpenChange={setShowMoreVariables}
                              >
                                {(disclosure) => (
                                  <div className="space-y-1.5">
                                    {disclosure.open && (
                                      <div
                                        {...disclosure.panelProps}
                                        className="flex flex-wrap gap-1.5"
                                      >
                                        {ADDITIONAL_WEBHOOK_VARIABLES.map((varName) => (
                                          <button
                                            key={varName}
                                            type="button"
                                            onClick={() => handleInsertVariableChip(varName)}
                                            className="rounded-lg border border-slate-200 bg-slate-100 px-2 py-1 font-mono text-[11px] font-medium text-slate-700 hover:bg-slate-200 focus-ring-visible"
                                          >
                                            {`{${varName}}`}
                                          </button>
                                        ))}
                                      </div>
                                    )}
                                    <button
                                      {...disclosure.triggerProps}
                                      type="button"
                                      onClick={disclosure.toggle}
                                      className="text-[11px] font-semibold text-indigo-700 hover:underline focus-ring-visible rounded-xs"
                                    >
                                      {disclosure.open
                                        ? 'Hide additional variables'
                                        : `Show ${ADDITIONAL_WEBHOOK_VARIABLES.length} more variables…`}
                                    </button>
                                  </div>
                                )}
                              </InlineDisclosure>
                              <div
                                role="status"
                                aria-live="polite"
                                aria-atomic="true"
                                data-testid="webhook-variable-chip-status"
                                className={
                                  variableChipStatus
                                    ? 'text-[11px] font-medium text-slate-700'
                                    : 'sr-only'
                                }
                              >
                                {variableChipStatus}
                              </div>
                            </div>
                          </div>
                        )}

                        {/* Collapsible Live JSON preview */}
                        <InlineDisclosure
                          open={showLiveJsonPreview}
                          onOpenChange={setShowLiveJsonPreview}
                          focusFirstOnOpen={false}
                        >
                          {(disclosure) => (
                            <div className="rounded-xl border border-slate-200 bg-slate-50/70 overflow-hidden">
                              <button
                                {...disclosure.triggerProps}
                                type="button"
                                onClick={disclosure.toggle}
                                className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-xs font-semibold text-slate-800 hover:bg-slate-100/80 focus-ring-visible"
                              >
                                <span className="inline-flex items-center gap-1.5">
                                  <CodeXml
                                    className="h-3.5 w-3.5 text-slate-600"
                                    aria-hidden="true"
                                  />
                                  Live JSON preview
                                </span>
                                {disclosure.open ? (
                                  <ChevronDown
                                    className="h-3.5 w-3.5 text-slate-500"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <ChevronRight
                                    className="h-3.5 w-3.5 text-slate-500"
                                    aria-hidden="true"
                                  />
                                )}
                              </button>
                              {disclosure.open && (
                                <div
                                  {...disclosure.panelProps}
                                  className="border-t border-slate-200 bg-white"
                                >
                                  <ScrollableRegion axis="x" ariaLabel="Live JSON payload preview">
                                    <pre
                                      data-testid="webhook-live-json-preview"
                                      className="p-3 font-mono text-[11px] leading-relaxed text-slate-800"
                                    >
                                      {liveJsonPreview}
                                    </pre>
                                  </ScrollableRegion>
                                </div>
                              )}
                            </div>
                          )}
                        </InlineDisclosure>
                      </div>
                    )
                  }
                />
              </div>
            ) : kind === 'email' ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="notif-channel-recipients"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Recipients
                  </label>
                  <span className="font-mono text-[11px] text-slate-500">
                    {recipients.length} / {MAX_EMAIL_RECIPIENTS}
                  </span>
                </div>
                <div
                  className={`flex min-h-[42px] flex-wrap items-center gap-1.5 rounded-lg border bg-white px-2.5 py-2 transition-colors focus-within:ring-2 ${
                    fieldErrors.recipients
                      ? 'border-rose-600 focus-within:ring-rose-600/20'
                      : 'border-slate-300 focus-within:border-indigo-500 focus-within:ring-indigo-500/20'
                  }`}
                >
                  {recipients.map((email) => (
                    <span
                      key={email}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-100 px-2 py-0.5 font-mono text-xs text-slate-800"
                    >
                      <span>{email}</span>
                      <button
                        type="button"
                        aria-label={`Remove ${email}`}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          removeRecipient(email);
                        }}
                        className="inline-flex h-4 w-4 items-center justify-center rounded text-slate-500 hover:bg-slate-200 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-indigo-600"
                      >
                        <X className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </span>
                  ))}
                  <input
                    ref={recipientInputRef}
                    id="notif-channel-recipients"
                    type="text"
                    inputMode="email"
                    value={recipientDraft}
                    aria-invalid={fieldErrors.recipients ? true : undefined}
                    aria-describedby={
                      fieldErrors.recipients
                        ? 'notif-channel-recipients-error'
                        : 'notif-channel-recipients-hint'
                    }
                    onChange={(ev) => {
                      setRecipientDraft(ev.target.value);
                      if (fieldErrors.recipients) {
                        setFieldErrors((prev) => ({ ...prev, recipients: undefined }));
                      }
                    }}
                    onKeyDown={handleRecipientKeyDown}
                    onBlur={handleRecipientBlur}
                    placeholder={recipients.length === 0 ? 'Add email…' : 'Add another…'}
                    className="min-w-[120px] flex-1 bg-transparent text-xs text-slate-900 placeholder:text-slate-400 focus:outline-hidden"
                  />
                </div>
                <FieldError id="notif-channel-recipients-error" error={fieldErrors.recipients} />
                <p id="notif-channel-recipients-hint" className="text-[11px] text-slate-500">
                  Up to 20 email addresses or distribution lists. Press Enter or comma to add.
                  Delivered via workspace SMTP relay.
                </p>
                {smtpQuery.isSuccess && !smtpSettings?.configured && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900">
                    <span>Workspace SMTP relay is not configured yet.</span>
                    <button
                      type="button"
                      onClick={openSmtpDialog}
                      className="font-semibold text-amber-950 underline hover:no-underline"
                    >
                      Configure SMTP
                    </button>
                  </div>
                )}
              </div>
            ) : (
              renderWebhookEndpointUrlField(
                kind === 'slack_webhook'
                  ? 'https://hooks.slack.com/services/T000/B000/XXX'
                  : 'https://hooks.example.com/unbak-alerts',
              )
            )}

            {(kind !== 'generic_webhook' || webhookEditorTab === 'settings') && (
              <>
                <CheckboxGroup
                  ref={eventsGroupRef}
                  legend="Events"
                  legendClassName="text-xs font-semibold text-slate-700"
                  error={fieldErrors.events}
                  errorId="notif-events-error"
                  className="space-y-2"
                >
                  <div
                    className={`space-y-2 rounded-xl border bg-slate-50/60 p-3 ${
                      fieldErrors.events
                        ? 'border-rose-600 ring-2 ring-rose-600/20'
                        : 'border-slate-200'
                    }`}
                  >
                    {PRIMARY_EVENT_OPTIONS.map((opt) => (
                      <OptionCheckboxItem
                        key={opt.kind}
                        id={`notif-event-${opt.kind}`}
                        label={opt.label}
                        description={opt.description}
                        badge={opt.badge}
                        checked={selectedEvents.includes(opt.kind)}
                        onChange={() => toggleEvent(opt.kind)}
                      />
                    ))}

                    <InlineDisclosure open={showMoreEvents} onOpenChange={setShowMoreEvents}>
                      {(disclosure) => (
                        <>
                          {disclosure.open && (
                            <div {...disclosure.panelProps} className="space-y-2">
                              {ADDITIONAL_EVENT_OPTIONS.map((opt) => (
                                <OptionCheckboxItem
                                  key={opt.kind}
                                  id={`notif-event-${opt.kind}`}
                                  label={opt.label}
                                  description={opt.description}
                                  checked={selectedEvents.includes(opt.kind)}
                                  onChange={() => toggleEvent(opt.kind)}
                                />
                              ))}
                            </div>
                          )}

                          <button
                            {...disclosure.triggerProps}
                            type="button"
                            onClick={disclosure.toggle}
                            className="text-xs font-semibold text-indigo-700 hover:underline pt-1"
                          >
                            {disclosure.open ? 'Hide additional events' : 'Show more events…'}
                          </button>
                        </>
                      )}
                    </InlineDisclosure>

                    {otherEventKinds.length > 0 && (
                      <div className="mt-2 space-y-2 rounded-lg border border-slate-200 bg-white p-2.5">
                        <div className="text-[11px] font-semibold text-slate-600">
                          Other subscribed events ({otherSubscribedEventCount})
                        </div>
                        {otherEventKinds.map((evKind) => (
                          <OptionCheckboxItem
                            key={evKind}
                            id={`notif-event-${evKind}`}
                            label={eventKindLabel(evKind)}
                            description={`Backend event: ${evKind}`}
                            checked={selectedEvents.includes(evKind)}
                            onChange={() => toggleEvent(evKind)}
                          />
                        ))}
                      </div>
                    )}

                    <div
                      data-testid="drift-routing-preview"
                      className={`mt-2 flex items-start gap-2 rounded-lg border px-2.5 py-2 text-[11px] ${
                        driftRoutingPreview.highlighted
                          ? 'border-amber-200 bg-amber-50 text-amber-900'
                          : 'border-slate-200 bg-white text-slate-700'
                      }`}
                    >
                      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        <span className="font-semibold">Drift routing preview:</span>{' '}
                        {driftRoutingPreview.summary}
                      </span>
                    </div>
                  </div>
                </CheckboxGroup>

                <fieldset className="space-y-2">
                  <legend className="text-xs font-semibold text-slate-700">
                    Environments (optional)
                  </legend>
                  <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/60 p-3">
                    {ENVIRONMENT_OPTIONS.map((opt) => (
                      <OptionCheckboxItem
                        key={opt.value}
                        id={`notif-env-${opt.value}`}
                        label={opt.label}
                        description={opt.description}
                        checked={selectedEnvironments.includes(opt.value)}
                        onChange={() => toggleEnvironment(opt.value)}
                      />
                    ))}
                  </div>
                  <p className="text-[11px] text-slate-500">
                    Leave unchecked to deliver matching events across all environments.
                  </p>
                </fieldset>

                <fieldset
                  ref={pipelinesFieldsetRef}
                  tabIndex={-1}
                  className="space-y-2 focus-ring-visible rounded-lg"
                >
                  <legend className="text-xs font-semibold text-slate-700">
                    Pipelines (optional)
                  </legend>
                  {unresolvedPipelineIds.length > 0 && (
                    <div
                      className={`space-y-2 rounded-xl border p-3 ${
                        canReadCatalog
                          ? 'border-amber-200 bg-amber-50'
                          : 'border-slate-200 bg-slate-50'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div
                          className={`inline-flex items-center gap-1.5 text-xs font-semibold ${
                            canReadCatalog ? 'text-amber-900' : 'text-slate-800'
                          }`}
                        >
                          {canReadCatalog ? (
                            <TriangleExclamationPoint
                              className="h-3.5 w-3.5 shrink-0"
                              aria-hidden="true"
                            />
                          ) : (
                            <Info
                              className="h-3.5 w-3.5 shrink-0 text-slate-600"
                              aria-hidden="true"
                            />
                          )}
                          <span>
                            {canReadCatalog
                              ? `${unresolvedPipelineIds.length} deleted ${unresolvedPipelineIds.length === 1 ? 'pipeline' : 'pipelines'} in scope`
                              : `${unresolvedPipelineIds.length} preserved ${unresolvedPipelineIds.length === 1 ? 'pipeline' : 'pipelines'} in scope`}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={removeUnresolvedPipelines}
                          className={`rounded text-xs font-semibold underline focus-ring-visible ${
                            canReadCatalog
                              ? 'text-amber-900 hover:text-amber-950'
                              : 'text-slate-700 hover:text-slate-900'
                          }`}
                        >
                          {canReadCatalog ? 'Remove deleted pipelines' : 'Clear pipeline scope'}
                        </button>
                      </div>
                      {!canReadCatalog && (
                        <p className="text-xs text-slate-600">
                          Clearing these scopes lets this channel match all pipelines.
                        </p>
                      )}
                      <div className="flex flex-wrap gap-1.5">
                        {unresolvedPipelineIds.map((pid, index) => {
                          const shortId = pid.slice(0, 8);
                          return (
                            <span
                              key={pid}
                              className={`inline-flex items-center gap-1.5 rounded-md border bg-white px-2 py-0.5 text-xs font-medium ${
                                canReadCatalog
                                  ? 'border-amber-300 text-amber-900'
                                  : 'border-slate-300 text-slate-800'
                              }`}
                            >
                              <span>
                                {canReadCatalog ? 'Deleted pipeline' : 'Scoped pipeline'} (
                                <span className="font-mono">{shortId}</span>)
                              </span>
                              <button
                                ref={getUnresolvedPipelineChipRef(index)}
                                type="button"
                                aria-label={`Remove ${canReadCatalog ? 'deleted' : 'scoped'} pipeline ${shortId}`}
                                onClick={() => {
                                  armUnresolvedPipelineChipFocus(index);
                                  togglePipelineId(pid);
                                }}
                                className={`rounded p-0.5 focus-ring-visible ${
                                  canReadCatalog
                                    ? 'text-amber-800 hover:bg-amber-100 hover:text-amber-950'
                                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                                }`}
                              >
                                <X className="h-3 w-3" aria-hidden="true" />
                              </button>
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  {canReadCatalog ? (
                    <PickerQueryState
                      isLoading={pipelinesQuery.isLoading}
                      error={pipelinesQuery.error}
                      isFetching={pipelinesQuery.isFetching}
                      onRetry={() => void pipelinesQuery.refetch()}
                      isEmpty={pipelines.length === 0}
                      loadingLabel="Loading pipelines…"
                      errorTitle="Could not load pipelines"
                      emptyContent={
                        <p className="rounded-xl border border-slate-200 bg-slate-50/60 px-3 py-2 text-xs text-slate-600">
                          No pipelines configured yet. Leave empty to match all pipelines.
                        </p>
                      }
                    >
                      <div className="max-h-36 overflow-y-auto space-y-2 rounded-xl border border-slate-200 bg-slate-50/60 p-3">
                        {pipelines.map((pipeline) => {
                          const inputId = `notif-pipeline-${pipeline.id}`;
                          return (
                            <div
                              key={pipeline.id}
                              className="flex items-center gap-2.5 select-none"
                            >
                              <Checkbox
                                id={inputId}
                                checked={selectedPipelineIds.includes(pipeline.id)}
                                onChange={() => togglePipelineId(pipeline.id)}
                              />
                              <label
                                htmlFor={inputId}
                                className="min-w-0 flex-1 cursor-pointer text-xs font-medium text-slate-900 truncate"
                              >
                                {pipeline.name}
                              </label>
                            </div>
                          );
                        })}
                      </div>
                    </PickerQueryState>
                  ) : (
                    <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
                      Pipeline scope filtering requires{' '}
                      <code className="font-mono text-[11px]">catalog:read</code> to browse
                      pipelines.
                    </p>
                  )}
                  <p className="text-[11px] text-slate-500">
                    Leave empty to receive matching events from all pipelines.
                  </p>
                </fieldset>

                <label
                  htmlFor="notif-channel-enabled"
                  className="flex items-center gap-2 cursor-pointer select-none"
                >
                  <Checkbox
                    id="notif-channel-enabled"
                    checked={enabled}
                    onChange={(ev) => setEnabled(ev.target.checked)}
                  />
                  <span className="text-xs font-medium text-slate-700">
                    Enable channel immediately
                  </span>
                </label>
              </>
            )}

            <LiveStatusRegion
              message={formFeedback?.text ?? null}
              tone={formFeedback?.kind === 'err' ? 'error' : 'success'}
              className="text-xs"
              onDismiss={() => setFormFeedback(null)}
            />

            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              {editingId && <OutlinedButton onClick={resetFormToNew}>Cancel</OutlinedButton>}
              <ActionButton
                tone="outlined"
                icon={<Send className="h-3.5 w-3.5" aria-hidden="true" />}
                pending={testChannelDraft.isPending}
                pendingLabel="Testing…"
                disabled={isSaving}
                onClick={() => void handleSendDraftTest()}
              >
                Send test
              </ActionButton>
              <ActionButton
                type="submit"

                pending={isSaving}
                pendingLabel={editingId ? 'Updating…' : 'Saving…'}
                disabled={testChannelDraft.isPending}
              >
                {editingId ? 'Update channel' : 'Save channel'}
              </ActionButton>
            </div>
          </form>
        </section>
      </div>

      {/* Bottom full-width Recent Deliveries card */}
      <section
        aria-label="Recent notification deliveries"
        className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4 shadow-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <Heading level="section">Recent Deliveries</Heading>
            <p className="text-xs text-slate-600 mt-0.5">
              Bounded delivery audit of recent webhook, Slack, and SMTP email dispatches (up to 3
              exponential retries on transient errors).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Select
              ref={deliveryChannelFilterRef}
              aria-label="Filter deliveries by channel"
              value={effectiveDeliveryChannelFilter}
              onChange={(ev) => {
                setDeliveryChannelFilter(ev.target.value);
                notifyDeliveryFilterChange('immediate');
              }}
              className="w-52 rounded-lg px-2.5 py-1.5 text-xs"
            >
              <option value="">All channels</option>
              {channels.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  {ch.name}
                </option>
              ))}
            </Select>
            <ActionButton
              tone="outlined"
              icon={<RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
              pending={deliveriesQuery.isFetching}
              size="sm"
              onClick={() => void deliveriesQuery.refetch()}
            >
              Refresh
            </ActionButton>
          </div>
        </div>

        <LiveStatusRegion
          message={deliveryFeedback?.text ?? null}
          tone={deliveryFeedback?.kind === 'err' ? 'error' : 'success'}
          className="text-xs"
          onDismiss={() => setDeliveryFeedback(null)}
        />

        <AsyncSection
          isLoading={deliveriesQuery.isLoading}
          error={deliveriesQuery.isError ? deliveriesQuery.error : undefined}
          isEmpty={deliveries.length === 0}
          onRetry={() => void deliveriesQuery.refetch()}
          isRetrying={deliveriesQuery.isFetching}
          loadingLabel="Loading recent deliveries…"
          loadingVariant="table"
          loadingCount={5}
          errorTitle="Could not load recent deliveries"
          empty={
            effectiveDeliveryChannelFilter ? (
              <EmptyState
                icon={Funnel}
                title="No deliveries match this channel filter"
                description={
                  filteredChannelName
                    ? `No recent deliveries have been recorded for "${filteredChannelName}".`
                    : 'No recent deliveries have been recorded for the selected channel.'
                }
                action={{
                  label: 'Clear filter',
                  variant: 'outlined',
                  onClick: () => {
                    armClearFilterFocusRestore();
                    setDeliveryChannelFilter('');
                    notifyDeliveryFilterChange('immediate');
                  },
                }}
                surface="plain"
                compact
              />
            ) : (
              <EmptyState
                icon={Bell}
                title="No outbound deliveries recorded yet"
                description="Use Send test on any channel to verify connectivity."
                surface="plain"
                compact
              />
            )
          }
        >
          <ScrollableRegion
            axis="x"
            ariaLabel="Recent notification deliveries table"
            className="rounded-xl border border-slate-200"
          >
            <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
              <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                <tr>
                  <th scope="col" className="px-4 py-2.5">
                    Timestamp (UTC)
                  </th>
                  <th scope="col" className="px-4 py-2.5">
                    Channel
                  </th>
                  <th scope="col" className="px-4 py-2.5">
                    Event
                  </th>
                  <th scope="col" className="px-4 py-2.5">
                    Status
                  </th>
                  <th scope="col" className="px-4 py-2.5">
                    Attempts
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-right">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {deliveries.map((delivery) => {
                  const badge = deliveryStatusBadge(delivery);
                  const BadgeIcon = badge.Icon;
                  const isExpanded = expandedDeliveryId === delivery.id;
                  const isRetrying = isRetryingDelivery(delivery.id);
                  const canRetry = delivery.status === 'failed' || delivery.status === 'blocked';
                  const detailRowId = `delivery-detail-${delivery.id}`;
                  const shortDeliveryId = delivery.id.slice(0, 8);

                  return (
                    <Fragment key={delivery.id}>
                      <tr className="hover:bg-slate-50/70">
                        <td className="px-4 py-3 font-mono text-[11px] text-slate-700 whitespace-nowrap">
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              aria-expanded={isExpanded}
                              aria-controls={isExpanded ? detailRowId : undefined}
                              aria-label={
                                isExpanded
                                  ? `Collapse delivery ${shortDeliveryId} details`
                                  : `Expand delivery ${shortDeliveryId} details`
                              }
                              onClick={() =>
                                setExpandedDeliveryId((prev) =>
                                  prev === delivery.id ? null : delivery.id,
                                )
                              }
                              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-600 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-600"
                            >
                              {isExpanded ? (
                                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                              ) : (
                                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                              )}
                            </button>
                            <span>{formatTimestamp(delivery.attempted_at)}</span>
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <div className="font-medium text-slate-900">{delivery.channel_name}</div>
                          <div className="text-[11px] text-slate-500">
                            {channelKindLabel(delivery.channel_kind)}
                          </div>
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                              {eventKindLabel(delivery.event_kind)}
                            </span>
                            {delivery.is_test && (
                              <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700">
                                Test
                              </span>
                            )}
                            {delivery.replayed_from_delivery_id && (
                              <span className="rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10px] font-semibold text-sky-800">
                                Replayed
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <span
                            className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap ${badge.className}`}
                          >
                            <BadgeIcon className="h-3 w-3" aria-hidden="true" />
                            {badge.label}
                          </span>
                          {delivery.error_detail && (
                            <div className="mt-1 max-w-xs text-[11px] text-slate-500 wrap-break-word">
                              {delivery.error_detail}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 font-mono text-slate-700 whitespace-nowrap">
                          {delivery.attempts}
                          {delivery.attempts > 1 && (
                            <span className="ml-1 font-sans text-[11px] text-slate-500">
                              ({delivery.attempts - 1}{' '}
                              {delivery.attempts - 1 === 1 ? 'retry' : 'retries'})
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <OutlinedButton
                              size="sm"
                              aria-expanded={isExpanded}
                              aria-controls={isExpanded ? detailRowId : undefined}
                              aria-label={
                                isExpanded
                                  ? `Hide delivery ${shortDeliveryId} details`
                                  : `Details for delivery ${shortDeliveryId}`
                              }
                              onClick={() =>
                                setExpandedDeliveryId((prev) =>
                                  prev === delivery.id ? null : delivery.id,
                                )
                              }
                            >
                              {isExpanded ? 'Hide' : 'Details'}
                            </OutlinedButton>
                            {canRetry && (
                              <OutlinedButton
                                size="sm"
                                pending={isRetrying}
                                aria-label={
                                  isRetrying
                                    ? `Retrying delivery ${shortDeliveryId}`
                                    : `Retry delivery ${shortDeliveryId}`
                                }
                                onClick={() => void handleRetryDelivery(delivery)}
                              >
                                <RotateCcw
                                  className={`h-3 w-3 ${isRetrying ? 'animate-spin' : ''}`}
                                  aria-hidden="true"
                                />
                                {isRetrying ? 'Retrying…' : 'Retry'}
                              </OutlinedButton>
                            )}
                          </div>
                        </td>
                      </tr>
                      {isExpanded && (
                        <tr id={detailRowId} className="bg-slate-50/80">
                          <td colSpan={6} className="px-4 py-3.5">
                            <div className="space-y-3">
                              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-600">
                                <span>
                                  Delivery ID:{' '}
                                  <code className="font-mono text-slate-800">{delivery.id}</code>
                                </span>
                                <span>
                                  Event ID:{' '}
                                  <code className="font-mono text-slate-800">
                                    {delivery.event_id}
                                  </code>
                                </span>
                                {delivery.replayed_from_delivery_id && (
                                  <span>
                                    Replayed from:{' '}
                                    <code className="font-mono text-slate-800">
                                      {delivery.replayed_from_delivery_id}
                                    </code>
                                  </span>
                                )}
                              </div>
                              <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                                <div className="space-y-1">
                                  <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                                    Request Payload Preview (metadata-only)
                                  </div>
                                  <ScrollableRegion
                                    axis="both"
                                    ariaLabel={`Request payload preview for delivery ${shortDeliveryId}`}
                                    className="max-h-56 rounded-lg border border-slate-200 bg-white p-3"
                                  >
                                    <pre className="font-mono text-[11px] text-slate-800 whitespace-pre-wrap wrap-break-word">
                                      {formatPayloadPreview(delivery.request_payload_preview)}
                                    </pre>
                                  </ScrollableRegion>
                                </div>
                                <div className="space-y-1">
                                  <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                                    Receiver Response Snippet
                                  </div>
                                  <ScrollableRegion
                                    axis="both"
                                    ariaLabel={`Receiver response snippet for delivery ${shortDeliveryId}`}
                                    className="max-h-56 rounded-lg border border-slate-200 bg-white p-3"
                                  >
                                    <pre className="font-mono text-[11px] text-slate-800 whitespace-pre-wrap wrap-break-word">
                                      {delivery.response_body_snippet ??
                                        'No response body returned.'}
                                    </pre>
                                  </ScrollableRegion>
                                </div>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </ScrollableRegion>
        </AsyncSection>
      </section>

      {/* Workspace SMTP Relay Configuration Dialog */}
      <ModalDialog
        open={smtpDialogOpen}
        onClose={handleCloseSmtpDialog}
        labelledBy="smtp-settings-dialog-title"
        initialFocusRef={smtpHostInputRef}
        returnFocusRef={configureSmtpButtonRef}
        preventClose={isSmtpMutationPending}
        className="w-full max-w-lg rounded-2xl bg-white shadow-xl border border-slate-200"
        formProps={{
          onSubmit: (ev) => void handleSaveSmtpSettings(ev),
          noValidate: true,
        }}
        header={
          <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
            <div>
              <Heading level="dialog" id="smtp-settings-dialog-title">
                Configure Workspace SMTP Relay
              </Heading>
              <p className="text-xs text-slate-600 mt-0.5">
                Used by all email alert channels. Relay hostnames are SSRF-checked before every
                connection.
              </p>
            </div>
            <button
              type="button"
              aria-label="Close SMTP settings dialog"
              disabled={isSmtpMutationPending}
              onClick={handleCloseSmtpDialog}
              className="rounded-lg p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        }
        footer={
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-slate-50/70 px-5 py-3.5">
            <div>
              {smtpSettings?.configured && (
                <InlineConfirmAction
                  triggerLabel="Clear SMTP"
                  triggerDisabled={isSmtpMutationPending}
                  confirmLabel="Confirm clear"
                  confirmPendingLabel="Clearing…"
                  cancelLabel="Cancel"
                  confirmGroupLabel="Confirm clear workspace SMTP relay"
                  confirmSummary={
                    activeEmailChannelCount > 0 ? (
                      <span className="text-xs font-medium text-amber-800">
                        Affects {activeEmailChannelCount} active email{' '}
                        {activeEmailChannelCount === 1 ? 'channel' : 'channels'}
                      </span>
                    ) : totalEmailChannelCount > 0 ? (
                      <span className="text-xs font-medium text-amber-800">
                        Affects {totalEmailChannelCount} email{' '}
                        {totalEmailChannelCount === 1 ? 'channel' : 'channels'}
                      </span>
                    ) : undefined
                  }
                  pending={clearSmtpSettings.isPending}
                  onConfirm={handleClearSmtpSettings}
                  triggerClassName="inline-flex items-center gap-1 rounded-lg border border-rose-600 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                  confirmClassName="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
                  cancelClassName="rounded-lg border border-outline bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                  confirmGroupClassName="flex flex-wrap items-center gap-2"
                  confirmActionsClassName="inline-flex items-center gap-1.5 shrink-0"
                />
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <OutlinedButton disabled={isSmtpMutationPending} onClick={handleCloseSmtpDialog}>
                Cancel
              </OutlinedButton>
              <OutlinedButton
                onClick={() => void handleTestDraftSmtp()}
                pending={testSmtpSettings.isPending}
                disabled={updateSmtpSettings.isPending || clearSmtpSettings.isPending}
              >
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                {testSmtpSettings.isPending ? 'Testing…' : 'Test SMTP'}
              </OutlinedButton>
              <ActionButton
                type="submit"
                pending={updateSmtpSettings.isPending}
                pendingLabel="Saving…"
                disabled={clearSmtpSettings.isPending || testSmtpSettings.isPending}
              >
                Save SMTP settings
              </ActionButton>
            </div>
          </div>
        }
      >
        <div className="space-y-4 p-5">
          <div className="space-y-1.5">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <FormField
                id="smtp-relay-host"
                label="SMTP Host"
                labelClassName="block text-xs font-semibold text-slate-700"
                error={smtpFieldErrors.host}
                className="sm:col-span-2 space-y-1.5"
              >
                {(controlProps) => (
                  <div className="relative">
                    <TextInput
                      ref={smtpHostInputRef}
                      {...controlProps}
                      disabled={isSmtpEndpointLocked}
                      value={smtpHost}
                      onChange={(ev) => {
                        setSmtpHost(ev.target.value);
                        if (smtpFieldErrors.host) {
                          setSmtpFieldErrors((prev) => ({ ...prev, host: undefined }));
                        }
                      }}
                      placeholder="smtp.corp.example.com"
                      className={`w-full rounded-lg px-3 py-2 text-xs font-mono ${
                        isSmtpEndpointLocked
                          ? 'pr-8 bg-slate-100 text-slate-500 cursor-not-allowed'
                          : ''
                      }`}
                      required
                    />
                    {isSmtpEndpointLocked && (
                      <Lock
                        className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500"
                        aria-hidden="true"
                      />
                    )}
                  </div>
                )}
              </FormField>

              <FormField
                id="smtp-relay-port"
                label="Port"
                labelClassName="block text-xs font-semibold text-slate-700"
                error={smtpFieldErrors.port}
                className="space-y-1.5"
              >
                {(controlProps) => (
                  <div className="relative">
                    <TextInput
                      {...controlProps}
                      disabled={isSmtpEndpointLocked}
                      type="number"
                      min={1}
                      max={65535}
                      value={smtpPort}
                      onChange={(ev) => {
                        setSmtpPort(ev.target.value);
                        if (smtpFieldErrors.port) {
                          setSmtpFieldErrors((prev) => ({ ...prev, port: undefined }));
                        }
                      }}
                      className={`w-full rounded-lg px-3 py-2 text-xs font-mono ${
                        isSmtpEndpointLocked
                          ? 'pr-8 bg-slate-100 text-slate-500 cursor-not-allowed'
                          : ''
                      }`}
                      required
                    />
                    {isSmtpEndpointLocked && (
                      <Lock
                        className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500"
                        aria-hidden="true"
                      />
                    )}
                  </div>
                )}
              </FormField>
            </div>
            {isSmtpEndpointLocked && (
              <p className="text-[11px] text-slate-600">
                Host, port, and password secret require{' '}
                <code className="font-mono">keys:manage</code> (Admin role) while a credential
                secret is bound.
              </p>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label
                htmlFor="smtp-relay-tls-mode"
                className="block text-xs font-semibold text-slate-700"
              >
                TLS Mode
              </label>
              <Select
                id="smtp-relay-tls-mode"
                value={smtpTlsMode}
                onChange={(ev) => {
                  const nextMode = ev.target.value as SmtpTlsMode;
                  setSmtpTlsMode(nextMode);
                  if (!isSmtpEndpointLocked) {
                    if (nextMode === 'tls' && smtpPort === '587') setSmtpPort('465');
                    if (nextMode === 'starttls' && smtpPort === '465') setSmtpPort('587');
                  }
                }}
                className="w-full rounded-lg px-3 py-2 text-xs"
              >
                <option value="starttls">STARTTLS (port 587)</option>
                <option value="tls">Implicit TLS (port 465)</option>
              </Select>
            </div>

            <FormField
              id="smtp-relay-from"
              label="From Address"
              labelClassName="block text-xs font-semibold text-slate-700"
              error={smtpFieldErrors.fromAddress}
              className="space-y-1.5"
            >
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  type="email"
                  value={smtpFromAddress}
                  onChange={(ev) => {
                    setSmtpFromAddress(ev.target.value);
                    if (smtpFieldErrors.fromAddress) {
                      setSmtpFieldErrors((prev) => ({ ...prev, fromAddress: undefined }));
                    }
                  }}
                  placeholder="alerts@unbak.example.com"
                  className="w-full rounded-lg px-3 py-2 text-xs font-mono"
                  required
                />
              )}
            </FormField>
          </div>

          <FormField
            id="smtp-relay-username"
            label="SMTP Username (optional)"
            labelClassName="block text-xs font-semibold text-slate-700"
            className="space-y-1.5"
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                value={smtpUsername}
                onChange={(ev) => setSmtpUsername(ev.target.value)}
                placeholder="e.g. alerts-relay"
                className="w-full rounded-lg px-3 py-2 text-xs font-mono"
              />
            )}
          </FormField>

          {canReadKeys ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="smtp-relay-secret"
                  className="block text-xs font-semibold text-slate-700"
                >
                  SMTP Password Secret (optional)
                </label>
                <OutlinedButton
                  disabled={!canManageKeys}
                  onClick={() => setCreateSecretTarget('smtp')}
                  title={
                    canManageKeys
                      ? 'Create a new envelope-encrypted SMTP relay credential secret'
                      : 'Creating secrets requires keys:manage (Admin role)'
                  }
                  size="sm"
                  className="shrink-0 whitespace-nowrap"
                >
                  + New Secret
                </OutlinedButton>
              </div>
              <QueryBackedSelect
                id="smtp-relay-secret"
                isLoading={keysQuery.isLoading}
                error={keysQuery.error}
                isFetching={keysQuery.isFetching}
                onRetry={() => void keysQuery.refetch()}
                loadingLabel="Loading SMTP credential secrets…"
                errorTitle="Could not load SMTP credential secrets"
                fallbackContent={
                  trimmedSmtpSecretId !== '' ? (
                    <TextInput
                      id="smtp-relay-secret"
                      type="text"
                      disabled={isSmtpSecretLocked}
                      value={smtpSecretId}
                      onChange={(ev) => setSmtpSecretId(ev.target.value)}
                      placeholder="e.g. 00000000-0000-4000-8013-000000000001"
                      className={`w-full rounded-lg px-3 py-2 text-xs font-mono ${
                        isSmtpSecretLocked ? 'bg-slate-100 text-slate-500 cursor-not-allowed' : ''
                      }`}
                    />
                  ) : undefined
                }
                disabled={isSmtpSecretLocked}
                value={smtpSecretId}
                onChange={(ev) => setSmtpSecretId(ev.target.value)}
                className={`w-full rounded-lg px-3 py-2 text-xs ${
                  isSmtpSecretLocked ? 'bg-slate-100 text-slate-500 cursor-not-allowed' : ''
                }`}
              >
                <option value="">None (unauthenticated relay)</option>
                {smtpCredentialSecrets.map((sec) => (
                  <option key={sec.id} value={sec.id}>
                    {sec.name} (v{sec.version})
                  </option>
                ))}
                {!hasSelectedSmtpSecretInList && (
                  <option value={trimmedSmtpSecretId}>
                    {legacySelectedSmtpSecret
                      ? `${legacySelectedSmtpSecret.name} (${formatSecretPurposeLabel(legacySelectedSmtpSecret.purpose)})`
                      : trimmedSmtpSecretId}
                  </option>
                )}
              </QueryBackedSelect>
              <p className="text-[11px] text-slate-500">
                {isSmtpSecretLocked ? (
                  <>
                    Attaching or changing an SMTP credential secret requires{' '}
                    <code className="font-mono">keys:manage</code> (Admin role).
                  </>
                ) : (
                  <>
                    Select an <code className="font-mono">smtp_credential</code> secret in{' '}
                    <code className="font-mono">unbak-keys</code>. Passwords are unwrapped in memory
                    only during delivery and never logged.
                  </>
                )}
              </p>
            </div>
          ) : (
            <FormField
              id="smtp-relay-secret"
              label="SMTP Password Secret ID (optional UUID)"
              labelClassName="block text-xs font-semibold text-slate-700"
              hint="Attaching or changing an smtp_credential secret requires keys:manage (Admin role)."
              className="space-y-1.5"
            >
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  disabled={isSmtpSecretLocked}
                  value={smtpSecretId}
                  onChange={(ev) => setSmtpSecretId(ev.target.value)}
                  placeholder="Optional smtp_credential secret UUID"
                  className={`w-full rounded-lg px-3 py-2 text-xs font-mono ${
                    isSmtpSecretLocked ? 'bg-slate-100 text-slate-500 cursor-not-allowed' : ''
                  }`}
                />
              )}
            </FormField>
          )}

          <FormField
            id="smtp-relay-test-recipient"
            label="Test Recipient (optional)"
            labelClassName="block text-xs font-semibold text-slate-700"
            hint="Leave blank to verify TLS/STARTTLS handshake and SMTP AUTH only, or enter an address to send a synthetic test email before saving."
            error={smtpFieldErrors.testRecipient}
            className="space-y-1.5"
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="email"
                value={smtpTestRecipient}
                onChange={(ev) => {
                  setSmtpTestRecipient(ev.target.value);
                  if (smtpFieldErrors.testRecipient) {
                    setSmtpFieldErrors((prev) => ({ ...prev, testRecipient: undefined }));
                  }
                }}
                placeholder="secops@example.com"
                className="w-full rounded-lg px-3 py-2 text-xs font-mono"
              />
            )}
          </FormField>

          <LiveStatusRegion
            message={smtpDialogFeedback?.text ?? null}
            tone={smtpDialogFeedback?.kind === 'err' ? 'error' : 'success'}
            className="text-xs"
            onDismiss={() => setSmtpDialogFeedback(null)}
          />
        </div>
      </ModalDialog>

      <CreateSecretDialog
        open={createSecretTarget !== null}
        defaultPurpose={
          (createSecretTarget === 'smtp'
            ? 'smtp_credential'
            : 'webhook_signing') satisfies SecretPurposeValue
        }
        allowedPurposes={
          createSecretTarget === 'smtp'
            ? ['smtp_credential']
            : createSecretTarget !== null
              ? ['webhook_signing']
              : undefined
        }
        title={
          createSecretTarget === 'smtp'
            ? 'New SMTP Relay Credential Secret'
            : 'New Webhook Signing Secret'
        }
        onClose={() => setCreateSecretTarget(null)}
        onCreated={(created) => {
          if (createSecretTarget === 'smtp' && created.purpose === 'smtp_credential') {
            setSmtpSecretId(created.id);
          } else if (createSecretTarget === 'webhook' && created.purpose === 'webhook_signing') {
            setSecretId(created.id);
          } else if (
            typeof createSecretTarget === 'object' &&
            createSecretTarget !== null &&
            createSecretTarget.kind === 'custom_header' &&
            created.purpose === 'webhook_signing'
          ) {
            updateCustomHeaderRow(createSecretTarget.rowId, { secretId: created.id });
          }
          setCreateSecretTarget(null);
        }}
      />
    </div>
  );
}
