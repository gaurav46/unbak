import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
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
  MessageSquare,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  useCreateNotificationChannel,
  useDeleteNotificationChannel,
  useKeys,
  useNotificationChannels,
  useNotificationDeliveries,
  usePipelines,
  useRetryNotificationDelivery,
  useTestNotificationChannel,
  useUpdateNotificationChannel,
} from '../api/hooks';
import type {
  NotificationChannel,
  NotificationChannelKind,
  NotificationDelivery,
  NotificationDeliveryStatus,
  PolicyEnvironment,
  RealtimeEventKind,
} from '../api/types';
import { AsyncSection } from './AsyncSection';
import { CreateSecretDialog } from './CreateSecretDialog';
import { EmptyState } from './EmptyState';
import {
  ActionButton,
  Checkbox,
  FieldError,
  FormField,
  OutlinedButton,
  Select,
  Switch,
  TextInput,
  focusFieldById,
} from './FormControls';
import { InlineConfirmAction } from './InlineConfirmAction';
import { LiveStatusRegion, LoadingStatus } from './LiveStatusRegion';
import { ScrollableRegion } from './ScrollableRegion';
import { useSession } from '../context/SessionContext';
import { sameStringSet, type RegisterDirtyGuard, type RequestNavigation } from '../lib/dirtyGuard';
import { formatTimestamp } from '../lib/format';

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

function channelKindLabel(kind: NotificationChannelKind): string {
  return kind === 'slack_webhook' ? 'Slack webhook' : 'Generic HTTPS';
}

function maskUrlForDisplay(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.endsWith('hooks.slack.com') && parsed.pathname.startsWith('/services/')) {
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

  const channelsQuery = useNotificationChannels(true);
  const keysQuery = useKeys(canReadKeys);
  const pipelinesQuery = usePipelines(canReadCatalog);
  const [deliveryChannelFilter, setDeliveryChannelFilter] = useState('');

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

  const createChannel = useCreateNotificationChannel();
  const updateChannel = useUpdateNotificationChannel();
  const deleteChannel = useDeleteNotificationChannel();
  const testChannel = useTestNotificationChannel();
  const retryDelivery = useRetryNotificationDelivery();

  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const configuredChannelsHeadingRef = useRef<HTMLHeadingElement | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editBaseline, setEditBaseline] = useState<ChannelFormSnapshot | null>(null);
  const [kind, setKind] = useState<NotificationChannelKind>('slack_webhook');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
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
    events?: string;
  }>({});
  const [formFeedback, setFormFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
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
  const [createSecretOpen, setCreateSecretOpen] = useState(false);

  const deliveries = deliveriesQuery.data ?? [];
  const secrets = keysQuery.data ?? [];
  const webhookSigningSecrets = secrets.filter((sec) => sec.purpose === 'webhook_signing');
  const trimmedSecretId = secretId.trim();
  const isRetainingExistingSecret = Boolean(
    editingId &&
      editBaseline?.secretId &&
      kind === 'generic_webhook' &&
      trimmedSecretId === editBaseline.secretId,
  );
  const isUrlLockedBySigningSecret = !canManageKeys && isRetainingExistingSecret;
  const hasSelectedSecretInList =
    trimmedSecretId === '' || webhookSigningSecrets.some((sec) => sec.id === trimmedSecretId);
  const legacySelectedSecret = !hasSelectedSecretInList
    ? secrets.find((sec) => sec.id === trimmedSecretId)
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

  const resetFormFields = useCallback(() => {
    setEditingId(null);
    setEditBaseline(null);
    setKind('slack_webhook');
    setName('');
    setUrl('');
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
    secretId,
    enabled,
    selectedEvents,
    selectedEnvironments,
    selectedPipelineIds,
  ]);

  const saveDisabledReason = useMemo(() => {
    if (!name.trim()) return 'Channel name is required.';
    if (!url.trim().startsWith('https://')) {
      return 'Endpoint URL must start with https:// (plain HTTP is blocked in production).';
    }
    if (selectedEvents.length === 0) return 'Select at least one subscribed event.';
    return undefined;
  }, [name, url, selectedEvents.length]);
  const canSave = saveDisabledReason === undefined;

  const validateChannelFields = useCallback((): string | null => {
    const trimmedName = name.trim();
    const trimmedUrl = url.trim();
    const nextFieldErrors: { name?: string; url?: string; events?: string } = {};
    if (!trimmedName) {
      nextFieldErrors.name = 'Channel name is required.';
    }
    if (!trimmedUrl.startsWith('https://')) {
      nextFieldErrors.url =
        'Endpoint URL must start with https:// (plain HTTP is blocked in production).';
    }
    if (selectedEvents.length === 0) {
      nextFieldErrors.events = 'Select at least one subscribed event.';
    }
    if (nextFieldErrors.name || nextFieldErrors.url || nextFieldErrors.events) {
      setFieldErrors(nextFieldErrors);
      if (nextFieldErrors.name) {
        focusFieldById('notif-channel-name');
        return nextFieldErrors.name;
      }
      if (nextFieldErrors.url) {
        focusFieldById('notif-channel-url');
        return nextFieldErrors.url;
      }
      focusFieldById(`notif-event-${PRIMARY_EVENT_OPTIONS[0]!.kind}`);
      return nextFieldErrors.events!;
    }
    setFieldErrors({});
    return null;
  }, [name, url, selectedEvents.length]);

  const saveChannelAsync = useCallback(async () => {
    setFormFeedback(null);

    const validationError = validateChannelFields();
    if (validationError) {
      throw new Error(validationError);
    }

    const trimmedName = name.trim();
    const trimmedUrl = url.trim();
    const effectiveSecretId =
      kind === 'generic_webhook' && trimmedSecretId ? trimmedSecretId : null;

    if (editingId) {
      await updateChannel.mutateAsync({
        id: editingId,
        body: {
          name: trimmedName,
          kind,
          url: trimmedUrl,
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
    if (validateChannelFields()) {
      return;
    }
    try {
      await saveChannelAsync();
    } catch (err) {
      setFormFeedback({ kind: 'err', text: errorMessage(err) });
    }
  };

  const handleToggleEnabled = async (channel: NotificationChannel) => {
    setChannelFeedback(null);
    setTogglingChannelId(channel.id);
    try {
      await updateChannel.mutateAsync({
        id: channel.id,
        body: { enabled: !channel.enabled },
      });
      setChannelFeedback({
        kind: 'ok',
        text: `${channel.name} ${!channel.enabled ? 'enabled' : 'paused'}.`,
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
        setChannelFeedback({
          kind: 'ok',
          text: `Test notification delivered to "${channel.name}" (HTTP ${delivery.http_status ?? 200}).`,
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
        setDeliveryFeedback({
          kind: 'ok',
          text: `Replayed delivery to "${replayed.channel_name}" (HTTP ${replayed.http_status ?? 200}).`,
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
                className="text-base font-semibold text-slate-900 focus:outline-none"
              >
                Configured Channels
              </h2>
              <p className="text-xs text-slate-600 mt-0.5">
                Outbound Slack and HTTPS webhook targets dispatched even when no browser is open.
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
                description="Add a Slack incoming webhook or HMAC-signed HTTPS endpoint on the right to receive real-time run failure, schema drift, and approval alerts."
                surface="plain"
                compact
              />
            }
          >
            <ul className="space-y-3" aria-label="Configured alert channels list">
              {channels.map((channel) => {
                const isSlack = channel.kind === 'slack_webhook';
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
                          <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-white border border-slate-200 text-slate-700">
                            {isSlack ? (
                              <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
                            ) : (
                              <Globe className="h-3.5 w-3.5" aria-hidden="true" />
                            )}
                          </span>
                          <span className="text-sm font-semibold text-slate-900 break-words">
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
                          {maskUrlForDisplay(channel.url)}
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
                          className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs"
                          disabled={isTesting || isRowLockedForDelete}
                          onClick={() => void handleSendTest(channel)}
                        >
                          <Send className="h-3 w-3" aria-hidden="true" />
                          {isTesting ? 'Sending…' : 'Send test'}
                        </OutlinedButton>
                        <OutlinedButton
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
                HTTPS-only targets with SSRF protection, no redirects, and metadata-only payloads.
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
              <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-slate-100 p-1">
                <button
                  type="button"
                  aria-pressed={kind === 'slack_webhook'}
                  onClick={() => setKind('slack_webhook')}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                    kind === 'slack_webhook'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
                  Slack webhook
                </button>
                <button
                  type="button"
                  aria-pressed={kind === 'generic_webhook'}
                  onClick={() => setKind('generic_webhook')}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                    kind === 'generic_webhook'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Globe className="h-3.5 w-3.5" aria-hidden="true" />
                  Generic HTTPS
                </button>
              </div>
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
                      : 'e.g. PagerDuty Security Webhook'
                  }
                  required
                />
              )}
            </FormField>

            <FormField
              id="notif-channel-url"
              label="Endpoint URL"
              labelClassName="block text-xs font-semibold text-slate-700"
              hint={
                isUrlLockedBySigningSecret ? (
                  <>
                    Changing the endpoint URL on a signed channel requires{' '}
                    <code className="font-mono">keys:manage</code> permission. Clear the signing
                    secret first or ask an administrator.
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
                <TextInput
                  {...controlProps}
                  type="url"
                  value={url}
                  disabled={isUrlLockedBySigningSecret}
                  onChange={(ev) => {
                    setUrl(ev.target.value);
                    if (fieldErrors.url) {
                      setFieldErrors((prev) => ({ ...prev, url: undefined }));
                    }
                  }}
                  className="w-full rounded-lg px-3 py-2 text-xs disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-500"
                  placeholder={
                    kind === 'slack_webhook'
                      ? 'https://hooks.slack.com/services/T000/B000/XXX'
                      : 'https://hooks.example.com/unbak-alerts'
                  }
                  required
                />
              )}
            </FormField>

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
                    <div className="flex items-center gap-1.5">
                      {!canManageKeys && trimmedSecretId && (
                        <OutlinedButton
                          onClick={() => setSecretId('')}
                          aria-label="Clear signing secret"
                          className="shrink-0 rounded-lg px-2.5 py-1.5 text-xs font-medium whitespace-nowrap"
                        >
                          Clear secret
                        </OutlinedButton>
                      )}
                      <OutlinedButton
                        disabled={!canManageKeys}
                        onClick={() => setCreateSecretOpen(true)}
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
                  </div>
                  {keysQuery.isLoading ? (
                    <LoadingStatus className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
                      Loading signing secrets…
                    </LoadingStatus>
                  ) : keysQuery.isError ? (
                    <div
                      role="alert"
                      className="flex items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2"
                    >
                      <span className="text-xs font-medium text-rose-700">
                        Could not load signing secrets
                      </span>
                      <button
                        type="button"
                        disabled={keysQuery.isFetching}
                        onClick={() => void keysQuery.refetch()}
                        className="shrink-0 rounded-md border border-rose-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-100/60 disabled:opacity-50"
                      >
                        {keysQuery.isFetching ? 'Retrying…' : 'Retry'}
                      </button>
                    </div>
                  ) : (
                    <Select
                      id="notif-channel-secret"
                      value={secretId}
                      disabled={!canManageKeys}
                      onChange={(ev) => setSecretId(ev.target.value)}
                      className="w-full rounded-lg px-3 py-2 text-xs disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-500"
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
                    </Select>
                  )}
                  <p className="text-[11px] text-slate-500">
                    {canManageKeys ? (
                      <>
                        Select a <code className="font-mono">webhook_signing</code> secret. Adds{' '}
                        <code className="font-mono">X-Unbak-Timestamp</code> and{' '}
                        <code className="font-mono">X-Unbak-Signature-256</code> headers.
                      </>
                    ) : (
                      <>
                        Attaching or changing a signing secret requires{' '}
                        <code className="font-mono">keys:manage</code> permission.
                      </>
                    )}
                  </p>
                </div>
              ) : canManageKeys ? (
                <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 space-y-2">
                  <label
                    htmlFor="notif-channel-secret"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Signing secret ID (optional UUID)
                  </label>
                  <div className="relative flex items-center">
                    <TextInput
                      id="notif-channel-secret"
                      type="text"
                      value={secretId}
                      onChange={(ev) => setSecretId(ev.target.value)}
                      placeholder="e.g. 00000000-0000-4000-8013-000000000001"
                      className={`w-full rounded-lg px-3 py-2 text-xs font-mono ${
                        secretId ? 'pr-14' : ''
                      }`}
                    />
                    {secretId && (
                      <button
                        type="button"
                        onClick={() => setSecretId('')}
                        aria-label="Clear signing secret ID"
                        className="absolute right-2 rounded px-2 py-0.5 text-[11px] font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-900 transition-colors"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  <p className="text-[11px] text-slate-500">
                    Paste a <code className="font-mono text-slate-700">webhook_signing</code> secret
                    UUID. Adds <code className="font-mono text-slate-700">X-Unbak-Timestamp</code>{' '}
                    and <code className="font-mono text-slate-700">X-Unbak-Signature-256</code>{' '}
                    headers.
                  </p>
                </div>
              ) : (
                <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="block text-xs font-semibold text-slate-700">
                      Signing secret (HMAC-SHA256)
                    </span>
                    {editingId && trimmedSecretId ? (
                      <OutlinedButton
                        onClick={() => setSecretId('')}
                        aria-label="Clear signing secret"
                        className="shrink-0 rounded-lg px-2.5 py-1 text-[11px] font-medium whitespace-nowrap"
                      >
                        Clear signing secret
                      </OutlinedButton>
                    ) : editingId && editBaseline?.secretId ? (
                      <OutlinedButton
                        onClick={() => setSecretId(editBaseline.secretId)}
                        className="shrink-0 rounded-lg px-2.5 py-1 text-[11px] font-medium whitespace-nowrap"
                      >
                        Keep existing secret
                      </OutlinedButton>
                    ) : null}
                  </div>
                  {editingId && trimmedSecretId ? (
                    <div className="flex items-center gap-1.5 text-xs text-slate-700">
                      <Lock className="h-3.5 w-3.5 text-emerald-700 shrink-0" aria-hidden="true" />
                      <span>This channel is signed with an administrator-managed secret.</span>
                    </div>
                  ) : editingId && editBaseline?.secretId ? (
                    <p className="text-xs text-amber-800">
                      Signing secret will be removed when you save. URL edits are now unlocked.
                    </p>
                  ) : (
                    <p className="text-xs text-slate-600">Unsigned channel.</p>
                  )}
                  <p className="text-[11px] text-slate-500">
                    Attaching or changing a{' '}
                    <code className="font-mono text-slate-700">webhook_signing</code> secret
                    requires <code className="font-mono text-slate-700">keys:manage</code>{' '}
                    permission (Admin role).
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

                {showMoreEvents &&
                  ADDITIONAL_EVENT_OPTIONS.map((opt) => {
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

                <button
                  type="button"
                  onClick={() => setShowMoreEvents((prev) => !prev)}
                  className="text-xs font-semibold text-indigo-700 hover:underline pt-1"
                >
                  {showMoreEvents ? 'Hide additional events' : 'Show more events…'}
                </button>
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
                pipelines.length === 0 ? (
                  <p className="rounded-xl border border-slate-200 bg-slate-50/60 px-3 py-2 text-xs text-slate-600">
                    No pipelines configured yet. Leave empty to match all pipelines.
                  </p>
                ) : (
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
                )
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

            <div className="flex items-center justify-end gap-2 pt-1">
              {editingId && (
                <OutlinedButton className="rounded-lg px-3.5 py-2 text-xs" onClick={resetFormToNew}>
                  Cancel
                </OutlinedButton>
              )}
              <ActionButton
                type="submit"
                className="rounded-lg px-4 py-2 text-xs"
                disabled={isSaving}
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
              Bounded delivery audit of recent webhook and Slack dispatches (up to 3 exponential
              retries on transient errors).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Select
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
                  onClick: () => setDeliveryChannelFilter(''),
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
                    HTTP Status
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

                  return (
                    <Fragment key={delivery.id}>
                      <tr className="hover:bg-slate-50/70">
                        <td className="px-4 py-3 font-mono text-[11px] text-slate-700 whitespace-nowrap">
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              aria-expanded={isExpanded}
                              aria-controls={detailRowId}
                              aria-label={
                                isExpanded
                                  ? `Collapse delivery ${delivery.id.slice(0, 8)} details`
                                  : `Expand delivery ${delivery.id.slice(0, 8)} details`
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
                            <div className="mt-1 max-w-xs text-[11px] text-slate-500 break-words">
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
                              aria-controls={detailRowId}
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
                                  <pre className="max-h-56 overflow-auto rounded-lg border border-slate-200 bg-white p-3 font-mono text-[11px] text-slate-800 whitespace-pre-wrap break-words">
                                    {formatPayloadPreview(delivery.request_payload_preview)}
                                  </pre>
                                </div>
                                <div className="space-y-1">
                                  <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                                    Receiver Response Snippet
                                  </div>
                                  <pre className="max-h-56 overflow-auto rounded-lg border border-slate-200 bg-white p-3 font-mono text-[11px] text-slate-800 whitespace-pre-wrap break-words">
                                    {delivery.response_body_snippet ?? 'No response body returned.'}
                                  </pre>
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

      <CreateSecretDialog
        open={createSecretOpen}
        defaultPurpose="webhook_signing"
        title="New Webhook Signing Secret"
        onClose={() => setCreateSecretOpen(false)}
        onCreated={(created) => {
          if (created.purpose === 'webhook_signing') {
            setSecretId(created.id);
          }
          setCreateSecretOpen(false);
        }}
      />
    </div>
  );
}
