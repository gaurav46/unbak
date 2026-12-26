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
  AlertTriangle,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Edit3,
  Filter,
  Globe,
  Lock,
  Mail,
  MessageSquare,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Server,
  ShieldAlert,
  Trash2,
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
  NotificationChannel,
  NotificationChannelKind,
  NotificationDelivery,
  NotificationDeliveryStatus,
  PolicyEnvironment,
  RealtimeEventKind,
  SmtpTlsMode,
  TestNotificationChannelDraftResponse,
  TestWorkspaceSmtpSettingsResponse,
} from '../api/types';
import { AsyncSection } from './AsyncSection';
import { CreateSecretDialog, type SecretPurposeValue } from './CreateSecretDialog';
import { EmptyState } from './EmptyState';
import {
  ActionButton,
  Checkbox,
  ClearableTextInput,
  FieldError,
  FormField,
  OutlinedButton,
  Select,
  Switch,
  TextInput,
  focusFieldById,
} from './FormControls';
import { InlineConfirmAction } from './InlineConfirmAction';
import { InlineDisclosure } from './InlineDisclosure';
import { LiveStatusRegion, LoadingStatus } from './LiveStatusRegion';
import { ModalDialog } from './ModalDialog';
import { PickerQueryState, QueryBackedSelect } from './PickerQueryState';
import { ScrollableRegion } from './ScrollableRegion';
import { useSession } from '../context/SessionContext';
import { sameStringSet, type RegisterDirtyGuard, type RequestNavigation } from '../lib/dirtyGuard';
import { formatTimestamp } from '../lib/format';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';

interface EventOption {
  kind: RealtimeEventKind;
  label: string;
  description: string;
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
    kind: 'schema_drift_detected',
    label: 'Schema drift detected',
    description: 'Source schema changes affecting governed tables or policies',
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
  return ALL_EVENT_LABELS.get(kind) ?? kind.replaceAll('_', ' ');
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
const BASIC_EMAIL_RE = /^[^\s@<>(),;:\\"[\]]+@[^\s@<>(),;:\\"[\]]+\.[^\s@<>(),;:\\"[\]]+$/;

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
  Icon: typeof CheckCircle2;
} {
  const status: NotificationDeliveryStatus = delivery.status;
  if (status === 'delivered') {
    const code = delivery.http_status ?? 200;
    return {
      label: `${code} OK`,
      className: 'border-emerald-200 bg-emerald-50 text-emerald-800',
      Icon: CheckCircle2,
    };
  }
  if (status === 'blocked') {
    return {
      label: delivery.http_status ? `Blocked (${delivery.http_status})` : 'Blocked (SSRF)',
      className: 'border-amber-200 bg-amber-50 text-amber-900',
      Icon: ShieldAlert,
    };
  }
  return {
    label: delivery.http_status ? `${delivery.http_status} Failed` : 'Failed',
    className: 'border-rose-200 bg-rose-50 text-rose-800',
    Icon: AlertTriangle,
  };
}

const DEFAULT_CHANNEL_EVENTS: readonly RealtimeEventKind[] = [
  'run_failed',
  'schema_drift_detected',
];

interface ChannelFormSnapshot {
  kind: NotificationChannelKind;
  name: string;
  url: string;
  recipients: readonly string[];
  secretId: string;
  enabled: boolean;
  events: readonly RealtimeEventKind[];
  environments: readonly PolicyEnvironment[];
  pipelineIds: readonly string[];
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

  const [fieldErrors, setFieldErrors] = useState<{
    name?: string;
    url?: string;
    recipients?: string;
    events?: string;
  }>({});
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
  const [testingChannelId, setTestingChannelId] = useState<string | null>(null);
  const [togglingChannelId, setTogglingChannelId] = useState<string | null>(null);
  const [deletingChannelId, setDeletingChannelId] = useState<string | null>(null);
  const [retryingDeliveryId, setRetryingDeliveryId] = useState<string | null>(null);
  const [expandedDeliveryId, setExpandedDeliveryId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [createSecretTarget, setCreateSecretTarget] = useState<'webhook' | 'smtp' | null>(null);

  // Workspace SMTP Relay modal state
  const [smtpDialogOpen, setSmtpDialogOpen] = useState(false);
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState('587');
  const [smtpTlsMode, setSmtpTlsMode] = useState<SmtpTlsMode>('starttls');
  const [smtpFromAddress, setSmtpFromAddress] = useState('');
  const [smtpUsername, setSmtpUsername] = useState('');
  const [smtpSecretId, setSmtpSecretId] = useState('');
  const [smtpTestRecipient, setSmtpTestRecipient] = useState('');
  const [smtpFieldErrors, setSmtpFieldErrors] = useState<{
    host?: string;
    port?: string;
    fromAddress?: string;
    testRecipient?: string;
  }>({});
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

  const armSmtpRetryFocusRestore = useDismissFocusRestore({
    isVisible: smtpQuery.isError,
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
  const filteredChannelName = useMemo(
    () => channels.find((ch) => ch.id === effectiveDeliveryChannelFilter)?.name ?? null,
    [channels, effectiveDeliveryChannelFilter],
  );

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
    Boolean(editBaseline?.secretId);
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

  const handleTestDraftSmtp = async () => {
    setSmtpDialogFeedback(null);
    const trimmedHost = smtpHost.trim();
    const parsedPort = Number.parseInt(smtpPort.trim(), 10);
    const trimmedFrom = smtpFromAddress.trim();
    const trimmedRecipient = smtpTestRecipient.trim();
    const nextErrors: {
      host?: string;
      port?: string;
      fromAddress?: string;
      testRecipient?: string;
    } = {};
    if (!trimmedHost) {
      nextErrors.host = 'SMTP relay host is required.';
    }
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      nextErrors.port = 'Port must be an integer between 1 and 65535.';
    }
    if (!isValidEmailAddress(trimmedFrom)) {
      nextErrors.fromAddress = 'Enter a valid RFC 5322 sender email address.';
    }
    if (trimmedRecipient && !isValidEmailAddress(trimmedRecipient)) {
      nextErrors.testRecipient = 'Enter a valid RFC 5322 test recipient email address.';
    }
    if (nextErrors.host || nextErrors.port || nextErrors.fromAddress || nextErrors.testRecipient) {
      setSmtpFieldErrors(nextErrors);
      if (nextErrors.host) focusFieldById('smtp-relay-host');
      else if (nextErrors.port) focusFieldById('smtp-relay-port');
      else if (nextErrors.fromAddress) focusFieldById('smtp-relay-from');
      else focusFieldById('smtp-relay-test-recipient');
      return;
    }
    setSmtpFieldErrors({});
    try {
      const res = await testSmtpSettings.mutateAsync({
        host: trimmedHost,
        port: parsedPort,
        tls_mode: smtpTlsMode,
        from_address: trimmedFrom,
        username: smtpUsername.trim() ? smtpUsername.trim() : null,
        secret_id: trimmedSmtpSecretId ? trimmedSmtpSecretId : null,
        test_recipient: trimmedRecipient ? trimmedRecipient : null,
      });
      setSmtpDialogFeedback(formatSmtpTestFeedback(res, trimmedRecipient || undefined));
    } catch (err) {
      setSmtpDialogFeedback({ kind: 'err', text: errorMessage(err) });
    }
  };

  const handleSaveSmtpSettings = async (ev: SubmitEvent<HTMLFormElement>) => {
    ev.preventDefault();
    setSmtpDialogFeedback(null);
    const trimmedHost = smtpHost.trim();
    const parsedPort = Number.parseInt(smtpPort.trim(), 10);
    const trimmedFrom = smtpFromAddress.trim();
    const nextErrors: {
      host?: string;
      port?: string;
      fromAddress?: string;
      testRecipient?: string;
    } = {};
    if (!trimmedHost) {
      nextErrors.host = 'SMTP relay host is required.';
    }
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      nextErrors.port = 'Port must be an integer between 1 and 65535.';
    }
    if (!isValidEmailAddress(trimmedFrom)) {
      nextErrors.fromAddress = 'Enter a valid RFC 5322 sender email address.';
    }
    if (nextErrors.host || nextErrors.port || nextErrors.fromAddress) {
      setSmtpFieldErrors(nextErrors);
      if (nextErrors.host) focusFieldById('smtp-relay-host');
      else if (nextErrors.port) focusFieldById('smtp-relay-port');
      else focusFieldById('smtp-relay-from');
      return;
    }
    setSmtpFieldErrors({});
    try {
      const saved = await updateSmtpSettings.mutateAsync({
        host: trimmedHost,
        port: parsedPort,
        tls_mode: smtpTlsMode,
        from_address: trimmedFrom,
        username: smtpUsername.trim() ? smtpUsername.trim() : null,
        secret_id: trimmedSmtpSecretId ? trimmedSmtpSecretId : null,
      });
      armInlineSmtpBannerFocusRestore();
      setSmtpDialogOpen(false);
      setSmtpFeedback({
        kind: 'ok',
        text: `Saved workspace SMTP relay (${saved.host}:${saved.port}, ${smtpTlsModeLabel(saved.tls_mode)}).`,
      });
    } catch (err) {
      setSmtpDialogFeedback({ kind: 'err', text: errorMessage(err) });
    }
  };

  const handleClearSmtpSettings = async () => {
    setSmtpDialogFeedback(null);
    try {
      await clearSmtpSettings.mutateAsync();
      setSmtpDialogOpen(false);
      setSmtpFeedback({
        kind: 'ok',
        text: 'Cleared workspace SMTP relay configuration.',
      });
    } catch (err) {
      setSmtpDialogFeedback({ kind: 'err', text: errorMessage(err) });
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
    setEditingId(null);
    setEditBaseline(null);
    setKind('slack_webhook');
    setName('');
    setUrl('');
    setRecipients([]);
    setRecipientDraft('');
    setSecretId('');
    setEnabled(true);
    setSelectedEvents([...DEFAULT_CHANNEL_EVENTS]);
    setSelectedEnvironments([]);
    setSelectedPipelineIds([]);
    setFieldErrors({});
  }, []);

  const resetFormToNewRaw = useCallback(() => {
    resetFormFields();
    setFormFeedback(null);
    nameInputRef.current?.focus();
  }, [resetFormFields]);

  const loadChannelForEditRaw = useCallback((channel: NotificationChannel) => {
    const baseline: ChannelFormSnapshot = {
      kind: channel.kind,
      name: channel.name,
      url: channel.url,
      recipients: [...(channel.recipients ?? [])],
      secretId: channel.secret_id ?? '',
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
  }, []);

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
    if (selectedEvents.length === 0) return 'Select at least one subscribed event.';
    return undefined;
  }, [kind, name, url, recipientDraft, commitRecipientDraft, selectedEvents.length]);
  const canSave = saveDisabledReason === undefined;

  const validateChannelFields = useCallback((): {
    error: string | null;
    effectiveRecipients: string[];
  } => {
    const trimmedName = name.trim();
    const trimmedUrl = url.trim();
    const nextFieldErrors: {
      name?: string;
      url?: string;
      recipients?: string;
      events?: string;
    } = {};
    let effectiveRecipients = recipients;
    if (!trimmedName) {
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
    if (selectedEvents.length === 0) {
      nextFieldErrors.events = 'Select at least one subscribed event.';
    }
    if (
      nextFieldErrors.name ||
      nextFieldErrors.url ||
      nextFieldErrors.recipients ||
      nextFieldErrors.events
    ) {
      setFieldErrors(nextFieldErrors);
      if (nextFieldErrors.name) {
        focusFieldById('notif-channel-name');
        return { error: nextFieldErrors.name, effectiveRecipients };
      }
      if (nextFieldErrors.url) {
        focusFieldById('notif-channel-url');
        return { error: nextFieldErrors.url, effectiveRecipients };
      }
      if (nextFieldErrors.recipients) {
        focusFieldById('notif-channel-recipients');
        return { error: nextFieldErrors.recipients, effectiveRecipients };
      }
      focusFieldById(`notif-event-${PRIMARY_EVENT_OPTIONS[0]!.kind}`);
      return { error: nextFieldErrors.events!, effectiveRecipients };
    }
    setFieldErrors({});
    return { error: null, effectiveRecipients };
  }, [kind, name, url, recipients, recipientDraft, commitRecipientDraft, selectedEvents.length]);

  const saveChannelAsync = useCallback(async () => {
    setFormFeedback(null);

    const { error: validationError, effectiveRecipients } = validateChannelFields();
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

  const handleSubmit = async (ev: SubmitEvent<HTMLFormElement>) => {
    ev.preventDefault();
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
    const trimmedUrl = url.trim();
    const nextFieldErrors: {
      url?: string;
      recipients?: string;
    } = {};
    let effectiveRecipients = recipients;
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
    if (nextFieldErrors.url || nextFieldErrors.recipients) {
      setFieldErrors((prev) => ({ ...prev, ...nextFieldErrors }));
      if (nextFieldErrors.url) focusFieldById('notif-channel-url');
      else focusFieldById('notif-channel-recipients');
      return;
    }
    setFieldErrors((prev) => ({ ...prev, url: undefined, recipients: undefined }));
    try {
      const res = await testChannelDraft.mutateAsync({
        name: name.trim(),
        kind,
        url: kind === 'email' ? '' : trimmedUrl,
        recipients: kind === 'email' ? effectiveRecipients : [],
        events: selectedEvents,
        secret_id: kind === 'generic_webhook' && trimmedSecretId ? trimmedSecretId : null,
        channel_id: editingId ?? null,
      });
      setFormFeedback(formatDraftChannelTestFeedback(res));
    } catch (err) {
      setFormFeedback({ kind: 'err', text: errorMessage(err) });
    }
  };

  const handleToggleEnabled = async (channel: NotificationChannel) => {
    setChannelFeedback(null);
    setTogglingChannelId(channel.id);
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
    } finally {
      setTogglingChannelId(null);
    }
  };

  const handleSendTest = async (channel: NotificationChannel) => {
    setChannelFeedback(null);
    setTestingChannelId(channel.id);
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
    } finally {
      setTestingChannelId(null);
    }
  };

  const handleDelete = async (channel: NotificationChannel) => {
    setChannelFeedback(null);
    setDeletingChannelId(channel.id);
    try {
      await deleteChannel.mutateAsync(channel.id);
      if (editingId === channel.id) {
        resetFormToNewRaw();
      }
      if (deliveryChannelFilter === channel.id) {
        setDeliveryChannelFilter('');
      }
      setConfirmDeleteId(null);
      setChannelFeedback({ kind: 'ok', text: `Deleted alert channel "${channel.name}".` });
    } catch (err) {
      setChannelFeedback({ kind: 'err', text: errorMessage(err) });
      throw err;
    } finally {
      setDeletingChannelId(null);
    }
  };

  const handleRetryDelivery = async (delivery: NotificationDelivery) => {
    setDeliveryFeedback(null);
    setRetryingDeliveryId(delivery.id);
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
    } finally {
      setRetryingDeliveryId(null);
    }
  };

  const isSaving = createChannel.isPending || updateChannel.isPending;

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
            {smtpQuery.isLoading ? (
              <LoadingStatus className="inline-flex rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] font-medium text-slate-600">
                Checking…
              </LoadingStatus>
            ) : smtpQuery.isError ? (
              <div role="alert" className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-200 bg-rose-50 px-2.5 py-0.5 text-[11px] font-semibold text-rose-800">
                  <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                  Could not load SMTP relay
                </span>
                <button
                  type="button"
                  disabled={smtpQuery.isFetching}
                  onClick={() => {
                    armSmtpRetryFocusRestore();
                    void smtpQuery.refetch();
                  }}
                  className="shrink-0 rounded-md border border-rose-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-100/60 disabled:opacity-50"
                >
                  {smtpQuery.isFetching ? 'Retrying…' : 'Retry'}
                </button>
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
              <OutlinedButton
                onClick={() => void handleTestSavedSmtp()}
                disabled={testSmtpSettings.isPending || smtpQuery.isLoading || smtpQuery.isError}
                className="inline-flex items-center gap-1.5 shrink-0 rounded-lg px-3 py-1.5 text-xs font-semibold disabled:cursor-not-allowed"
              >
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                {testSmtpSettings.isPending && !smtpDialogOpen ? 'Testing…' : 'Test SMTP'}
              </OutlinedButton>
            )}
            <OutlinedButton
              ref={configureSmtpButtonRef}
              onClick={openSmtpDialog}
              disabled={smtpQuery.isLoading || smtpQuery.isError}
              title={
                smtpQuery.isError
                  ? 'Retry loading workspace SMTP relay settings before configuring'
                  : smtpQuery.isLoading
                    ? 'Waiting for workspace SMTP relay settings to load'
                    : undefined
              }
              className="shrink-0 rounded-lg px-3 py-1.5 text-xs font-semibold disabled:cursor-not-allowed"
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
              <h2
                ref={configuredChannelsHeadingRef}
                tabIndex={-1}
                className="text-base font-semibold text-slate-900 focus-ring-visible"
              >
                Configured Channels
              </h2>
              <p className="text-xs text-slate-600 mt-0.5">
                Outbound email, Slack, and HTTPS webhook targets dispatched even when no browser is
                open.
              </p>
            </div>
            <OutlinedButton
              onClick={resetFormToNew}
              className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs"
            >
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
                const isTesting = testingChannelId === channel.id;
                const isToggling = togglingChannelId === channel.id;
                const isDeleting = deletingChannelId === channel.id && deleteChannel.isPending;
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
                          <span className="rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700">
                            {channelKindLabel(channel.kind)}
                          </span>
                          {channel.secret_id && (
                            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
                              <Lock className="h-3 w-3" aria-hidden="true" />
                              HMAC-SHA256 signed
                            </span>
                          )}
                        </div>

                        <div className="font-mono text-xs text-slate-600 break-all">
                          {isEmail
                            ? (channel.recipients ?? []).join(', ')
                            : maskUrlForDisplay(channel.url)}
                        </div>

                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {channel.events.map((ev) => (
                            <span
                              key={ev}
                              className="rounded-md bg-white border border-slate-200 px-2 py-0.5 text-[11px] font-medium text-slate-700"
                            >
                              {eventKindLabel(ev)}
                            </span>
                          ))}
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600">
                            <Filter className="h-3 w-3" aria-hidden="true" />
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
                              {(channel.pipeline_ids ?? []).map((pid) => (
                                <span
                                  key={pid}
                                  className="rounded-full border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-800"
                                >
                                  {pipelineNameById.get(pid) ?? `pipeline:${pid.slice(0, 8)}`}
                                </span>
                              ))}
                            </>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <Switch
                          size="md"
                          checked={channel.enabled}
                          aria-label={`Enable ${channel.name}`}
                          disabled={isToggling || isRowLockedForDelete}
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
                        <OutlinedButton
                          aria-label={`Send test for ${channel.name}`}
                          className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs"
                          disabled={isTesting || isRowLockedForDelete}
                          onClick={() => void handleSendTest(channel)}
                        >
                          <Send className="h-3 w-3" aria-hidden="true" />
                          {isTesting ? 'Sending…' : 'Send test'}
                        </OutlinedButton>
                        <OutlinedButton
                          aria-label={`Edit ${channel.name}`}
                          className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs"
                          disabled={isRowLockedForDelete}
                          onClick={() => loadChannelForEdit(channel)}
                        >
                          <Edit3 className="h-3 w-3" aria-hidden="true" />
                          Edit
                        </OutlinedButton>
                        <InlineConfirmAction
                          confirming={isConfirmingDelete}
                          onConfirmingChange={(next) =>
                            setConfirmDeleteId(next ? channel.id : null)
                          }
                          triggerLabel="Delete"
                          triggerIcon={
                            <Trash2 className="h-3 w-3 text-rose-600" aria-hidden="true" />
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
              <h2 className="text-base font-semibold text-slate-900">
                {editingId ? 'Edit Alert Channel' : 'New Alert Channel'}
              </h2>
              <p className="text-xs text-slate-600 mt-0.5">
                Route governance alerts to email, Slack, or HTTPS webhooks with SSRF protection and
                metadata-only payloads.
              </p>
            </div>
            {editingId && (
              <OutlinedButton className="px-2.5 py-1 text-xs" onClick={resetFormToNew}>
                Cancel edit
              </OutlinedButton>
            )}
          </div>

          <form onSubmit={(ev) => void handleSubmit(ev)} className="space-y-4" noValidate>
            {/* Kind segmented control */}
            <fieldset className="space-y-1.5">
              <legend className="text-xs font-semibold text-slate-700">Target type</legend>
              <div className="grid grid-cols-3 gap-1 rounded-xl bg-slate-100 p-1">
                <button
                  type="button"
                  disabled={isWebhookEndpointLocked}
                  aria-pressed={kind === 'slack_webhook'}
                  title={
                    isWebhookEndpointLocked
                      ? 'Changing target type requires keys:manage (Admin role) while a signing secret is bound'
                      : undefined
                  }
                  onClick={() => {
                    setKind('slack_webhook');
                    setFieldErrors((prev) => ({ ...prev, recipients: undefined }));
                  }}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                    kind === 'slack_webhook'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900 disabled:hover:text-slate-600'
                  }`}
                >
                  <MessageSquare className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">Slack webhook</span>
                </button>
                <button
                  type="button"
                  disabled={isWebhookEndpointLocked}
                  aria-pressed={kind === 'generic_webhook'}
                  title={
                    isWebhookEndpointLocked
                      ? 'Changing target type requires keys:manage (Admin role) while a signing secret is bound'
                      : undefined
                  }
                  onClick={() => {
                    setKind('generic_webhook');
                    setFieldErrors((prev) => ({ ...prev, recipients: undefined }));
                  }}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                    kind === 'generic_webhook'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900 disabled:hover:text-slate-600'
                  }`}
                >
                  <Globe className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">Generic HTTPS</span>
                </button>
                <button
                  type="button"
                  disabled={isWebhookEndpointLocked}
                  aria-pressed={kind === 'email'}
                  title={
                    isWebhookEndpointLocked
                      ? 'Changing target type requires keys:manage (Admin role) while a signing secret is bound'
                      : undefined
                  }
                  onClick={() => {
                    setKind('email');
                    setFieldErrors((prev) => ({ ...prev, url: undefined }));
                  }}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                    kind === 'email'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900 disabled:hover:text-slate-600'
                  }`}
                >
                  <Mail className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">Email</span>
                </button>
              </div>
              {isWebhookEndpointLocked && (
                <p className="text-[11px] text-slate-500">
                  Target type requires <code className="font-mono">keys:manage</code> (Admin role)
                  while a signing secret is bound.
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

            {kind === 'email' ? (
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
                    className="min-w-[120px] flex-1 bg-transparent text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none"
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
              <FormField
                id="notif-channel-url"
                label="Endpoint URL"
                labelClassName="block text-xs font-semibold text-slate-700"
                hint={
                  isWebhookEndpointLocked ? (
                    <>
                      Endpoint URL requires <code className="font-mono">keys:manage</code> (Admin
                      role) while a signing secret is bound.
                    </>
                  ) : (
                    <>
                      Must use <code className="font-mono">https://</code>. Loopback, link-local,
                      metadata, and private IPs are blocked by server policy.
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
                        isWebhookEndpointLocked
                          ? 'pr-8 bg-slate-100 text-slate-500 cursor-not-allowed'
                          : ''
                      }`}
                      placeholder={
                        kind === 'slack_webhook'
                          ? 'https://hooks.slack.com/services/T000/B000/XXX'
                          : 'https://hooks.example.com/unbak-alerts'
                      }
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
            )}

            {kind === 'generic_webhook' &&
              (canReadKeys ? (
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
                      className="shrink-0 rounded-lg px-3 py-1.5 text-xs font-semibold whitespace-nowrap disabled:cursor-not-allowed"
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
                      isWebhookSecretLocked ? 'bg-slate-100 text-slate-500 cursor-not-allowed' : ''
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
                          ? `${legacySelectedSecret.name} (${legacySelectedSecret.purpose})`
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
                        Select a <code className="font-mono">webhook_signing</code> secret. Adds{' '}
                        <code className="font-mono">X-Unbak-Timestamp</code> and{' '}
                        <code className="font-mono">X-Unbak-Signature-256</code> headers.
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
                      isWebhookSecretLocked ? 'bg-slate-100 text-slate-500 cursor-not-allowed' : ''
                    }`}
                    clearButtonClassName="min-h-[34px] min-w-6 px-3"
                  />
                  <p className="text-[11px] text-slate-500">
                    {isWebhookSecretLocked ? (
                      <>
                        Attaching or changing a signing secret requires{' '}
                        <code className="font-mono text-slate-700">keys:manage</code> (Admin role).
                      </>
                    ) : (
                      <>
                        Paste a <code className="font-mono text-slate-700">webhook_signing</code>{' '}
                        secret UUID from an administrator. Adds{' '}
                        <code className="font-mono text-slate-700">X-Unbak-Timestamp</code> and{' '}
                        <code className="font-mono text-slate-700">X-Unbak-Signature-256</code>{' '}
                        headers.
                      </>
                    )}
                  </p>
                </div>
              ))}

            <fieldset
              className="space-y-2"
              aria-invalid={fieldErrors.events ? true : undefined}
              aria-describedby={fieldErrors.events ? 'notif-events-error' : undefined}
            >
              <legend className="text-xs font-semibold text-slate-700">Events</legend>
              <div
                className={`space-y-2 rounded-xl border bg-slate-50/60 p-3 ${
                  fieldErrors.events
                    ? 'border-rose-600 ring-2 ring-rose-600/20'
                    : 'border-slate-200'
                }`}
              >
                {PRIMARY_EVENT_OPTIONS.map((opt) => {
                  const inputId = `notif-event-${opt.kind}`;
                  return (
                    <div key={opt.kind} className="flex items-start gap-2.5 select-none">
                      <Checkbox
                        id={inputId}
                        checked={selectedEvents.includes(opt.kind)}
                        onChange={() => toggleEvent(opt.kind)}
                        className="mt-0.5"
                      />
                      <label htmlFor={inputId} className="min-w-0 cursor-pointer">
                        <span className="block text-xs font-medium text-slate-900">
                          {opt.label}
                        </span>
                        <span className="block text-[11px] text-slate-500">{opt.description}</span>
                      </label>
                    </div>
                  );
                })}

                <InlineDisclosure open={showMoreEvents} onOpenChange={setShowMoreEvents}>
                  {(disclosure) => (
                    <>
                      {disclosure.open && (
                        <div {...disclosure.panelProps} className="space-y-2">
                          {ADDITIONAL_EVENT_OPTIONS.map((opt) => {
                            const inputId = `notif-event-${opt.kind}`;
                            return (
                              <div key={opt.kind} className="flex items-start gap-2.5 select-none">
                                <Checkbox
                                  id={inputId}
                                  checked={selectedEvents.includes(opt.kind)}
                                  onChange={() => toggleEvent(opt.kind)}
                                  className="mt-0.5"
                                />
                                <label htmlFor={inputId} className="min-w-0 cursor-pointer">
                                  <span className="block text-xs font-medium text-slate-900">
                                    {opt.label}
                                  </span>
                                  <span className="block text-[11px] text-slate-500">
                                    {opt.description}
                                  </span>
                                </label>
                              </div>
                            );
                          })}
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
              </div>
              <FieldError id="notif-events-error" error={fieldErrors.events} />
            </fieldset>

            <fieldset className="space-y-2">
              <legend className="text-xs font-semibold text-slate-700">
                Environments (optional)
              </legend>
              <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/60 p-3">
                {ENVIRONMENT_OPTIONS.map((opt) => {
                  const inputId = `notif-env-${opt.value}`;
                  return (
                    <div key={opt.value} className="flex items-start gap-2.5 select-none">
                      <Checkbox
                        id={inputId}
                        checked={selectedEnvironments.includes(opt.value)}
                        onChange={() => toggleEnvironment(opt.value)}
                        className="mt-0.5"
                      />
                      <label htmlFor={inputId} className="min-w-0 cursor-pointer">
                        <span className="block text-xs font-medium text-slate-900">
                          {opt.label}
                        </span>
                        <span className="block text-[11px] text-slate-500">{opt.description}</span>
                      </label>
                    </div>
                  );
                })}
              </div>
              <p className="text-[11px] text-slate-500">
                Leave unchecked to deliver matching events across all environments.
              </p>
            </fieldset>

            <fieldset className="space-y-2">
              <legend className="text-xs font-semibold text-slate-700">Pipelines (optional)</legend>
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
                        <div key={pipeline.id} className="flex items-center gap-2.5 select-none">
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
                  <code className="font-mono text-[11px]">catalog:read</code> to browse pipelines.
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
              <span className="text-xs font-medium text-slate-700">Enable channel immediately</span>
            </label>

            <LiveStatusRegion
              message={formFeedback?.text ?? null}
              tone={formFeedback?.kind === 'err' ? 'error' : 'success'}
              className="text-xs"
              onDismiss={() => setFormFeedback(null)}
            />

            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              {editingId && (
                <OutlinedButton className="rounded-lg px-3.5 py-2 text-xs" onClick={resetFormToNew}>
                  Cancel
                </OutlinedButton>
              )}
              <OutlinedButton
                onClick={() => void handleSendDraftTest()}
                disabled={testChannelDraft.isPending || isSaving}
                className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold"
              >
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                {testChannelDraft.isPending ? 'Testing…' : 'Send test'}
              </OutlinedButton>
              <ActionButton
                type="submit"
                className="rounded-lg px-4 py-2 text-xs"
                disabled={isSaving || testChannelDraft.isPending}
              >
                {isSaving
                  ? editingId
                    ? 'Updating…'
                    : 'Saving…'
                  : editingId
                    ? 'Update channel'
                    : 'Save channel'}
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
            <h2 className="text-base font-semibold text-slate-900">Recent Deliveries</h2>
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
              onChange={(ev) => setDeliveryChannelFilter(ev.target.value)}
              className="w-52 rounded-lg px-2.5 py-1.5 text-xs"
            >
              <option value="">All channels</option>
              {channels.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  {ch.name}
                </option>
              ))}
            </Select>
            <OutlinedButton
              className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs"
              disabled={deliveriesQuery.isFetching}
              onClick={() => void deliveriesQuery.refetch()}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${deliveriesQuery.isFetching ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              Refresh
            </OutlinedButton>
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
          errorTitle="Could not load recent deliveries"
          empty={
            effectiveDeliveryChannelFilter ? (
              <EmptyState
                icon={Filter}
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
                  const isRetrying = retryingDeliveryId === delivery.id;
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
                              className="rounded-lg px-2.5 py-1 text-xs"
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
                                className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs"
                                disabled={isRetrying}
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
        onClose={() => setSmtpDialogOpen(false)}
        labelledBy="smtp-settings-dialog-title"
        initialFocusRef={smtpHostInputRef}
        returnFocusRef={configureSmtpButtonRef}
        className="w-full max-w-lg rounded-2xl bg-white shadow-xl border border-slate-200"
        formProps={{
          onSubmit: (ev) => void handleSaveSmtpSettings(ev),
          noValidate: true,
        }}
        header={
          <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
            <div>
              <h2
                id="smtp-settings-dialog-title"
                className="text-base font-semibold text-slate-900"
              >
                Configure Workspace SMTP Relay
              </h2>
              <p className="text-xs text-slate-600 mt-0.5">
                Used by all email alert channels. Relay hostnames are SSRF-checked before every
                connection.
              </p>
            </div>
            <button
              type="button"
              aria-label="Close SMTP settings dialog"
              onClick={() => setSmtpDialogOpen(false)}
              className="rounded-lg p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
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
                  triggerDisabled={clearSmtpSettings.isPending || updateSmtpSettings.isPending}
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
              <OutlinedButton
                onClick={() => setSmtpDialogOpen(false)}
                className="rounded-lg px-3.5 py-1.5 text-xs"
              >
                Cancel
              </OutlinedButton>
              <OutlinedButton
                onClick={() => void handleTestDraftSmtp()}
                disabled={
                  testSmtpSettings.isPending ||
                  updateSmtpSettings.isPending ||
                  clearSmtpSettings.isPending
                }
                className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold"
              >
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                {testSmtpSettings.isPending ? 'Testing…' : 'Test SMTP'}
              </OutlinedButton>
              <ActionButton
                type="submit"
                disabled={
                  updateSmtpSettings.isPending ||
                  clearSmtpSettings.isPending ||
                  testSmtpSettings.isPending
                }
                className="rounded-lg px-4 py-1.5 text-xs"
              >
                {updateSmtpSettings.isPending ? 'Saving…' : 'Save SMTP settings'}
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
                  className="shrink-0 rounded-lg px-2.5 py-1 text-xs font-semibold whitespace-nowrap disabled:cursor-not-allowed"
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
                      ? `${legacySelectedSmtpSecret.name} (${legacySelectedSmtpSecret.purpose})`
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
            : createSecretTarget === 'webhook'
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
          }
          setCreateSecretTarget(null);
        }}
      />
    </div>
  );
}
