import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type Ref,
  type RefObject,
  type SubmitEvent,
} from 'react';
import {
  ChevronDown,
  ChevronRight,
  CodeXml,
  Globe,
  Info,
  Lock,
  Mail,
  MessageSquare,
  Plus,
  Send,
  Trash,
  TriangleExclamationPoint,
  X,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  useCreateNotificationChannel,
  useTestNotificationChannelDraft,
  useUpdateNotificationChannel,
} from '../api/hooks';
import type {
  NotificationChannel,
  NotificationChannelKind,
  Pipeline,
  PolicyEnvironment,
  RealtimeEventKind,
  SecretRef,
  WebhookCustomHeader,
  WebhookPayloadProperty,
} from '../api/types';
import { CreateSecretDialog } from './CreateSecretDialog';
import {
  ActionButton,
  Checkbox,
  CheckboxGroup,
  ClearableTextInput,
  FieldError,
  FormField,
  Heading,
  OutlinedButton,
  Select,
  SoftDisabledButton,
  TextInput,
  focusFieldById,
  focusFirstCheckbox,
} from './FormControls';
import { InlineDisclosure } from './InlineDisclosure';
import { LiveStatusRegion } from './LiveStatusRegion';
import { PickerQueryState, QueryBackedSelect } from './PickerQueryState';
import { ScrollableRegion } from './ScrollableRegion';
import { SecretProvenanceSummary } from './SecretProvenanceSummary';
import { Tabs } from './Tabs';
import { sameStringSet, type RegisterDirtyGuard, type RequestNavigation } from '../lib/dirtyGuard';
import { formatSecretOptionLabel, type SecretPurposeValue } from '../lib/secretMetadata';
import { useDismissFocusRestore, useListRemovalFocus } from '../lib/useDismissFocusRestore';
import { useFocusHandoff } from '../lib/useFocusHandoff';
import {
  ADDITIONAL_EVENT_OPTIONS,
  ADDITIONAL_WEBHOOK_VARIABLES,
  ALL_EVENT_LABELS,
  DEFAULT_CHANNEL_EVENTS,
  ENVIRONMENT_OPTIONS,
  GENERIC_WEBHOOK_TABS,
  MAX_CUSTOM_HEADERS,
  MAX_EMAIL_RECIPIENTS,
  MAX_PAYLOAD_PROPERTIES,
  PRIMARY_EVENT_OPTIONS,
  PRIMARY_WEBHOOK_VARIABLES,
  SAMPLE_WEBHOOK_EVENT_VALUES,
  customHeaderFieldId,
  describeDriftRouting,
  eventKindLabel,
  formatDraftChannelTestFeedback,
  isValidEmailAddress,
  renderWebhookTemplatePreview,
  serializeCustomHeadersForCompare,
  serializePayloadPropertiesForCompare,
  toCustomHeaderDrafts,
  toPayloadPropertyDrafts,
  validateCustomHeadersDraft,
  validatePayloadPropertiesDraft,
  type ChannelFieldErrors,
  type ChannelFormSnapshot,
  type CustomHeaderDraft,
  type CustomHeaderRowError,
  type FeedbackMessage,
  type GenericWebhookEditorTab,
  type PayloadPropertyDraft,
} from './notificationChannelHelpers';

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

export interface ChannelEditorFormHandle {
  loadChannel: (channel: NotificationChannel) => void;
  resetToNew: () => void;
  syncChannelEnabled: (channelId: string, enabled: boolean) => void;
  handleChannelDeleted: (channelId: string) => void;
  armInlineSmtpBannerFocusRestore: () => void;
}

export interface ChannelEditorFormProps {
  editorRef: Ref<ChannelEditorFormHandle>;
  canReadKeys: boolean;
  canManageKeys: boolean;
  canReadCatalog: boolean;
  secrets: readonly SecretRef[];
  keysIsLoading: boolean;
  keysError: unknown;
  keysIsFetching: boolean;
  onRetryKeys: () => void;
  pipelines: readonly Pipeline[];
  pipelinesIsLoading: boolean;
  pipelinesError: unknown;
  pipelinesIsFetching: boolean;
  pipelinesIsSuccess: boolean;
  onRetryPipelines: () => void;
  pipelineNameById: ReadonlyMap<string, string>;
  smtpConfigured: boolean;
  smtpIsSuccess: boolean;
  canConfigureSmtp?: boolean;
  configureSmtpButtonRef: RefObject<HTMLButtonElement | null>;
  onOpenSmtpDialog: () => void;
  onEditingChannelIdChange: (channelId: string | null) => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onRequestNavigation?: RequestNavigation;
}

export const ChannelEditorForm = memo(function ChannelEditorForm({
  editorRef,
  canReadKeys,
  canManageKeys,
  canReadCatalog,
  secrets,
  keysIsLoading,
  keysError,
  keysIsFetching,
  onRetryKeys,
  pipelines,
  pipelinesIsLoading,
  pipelinesError,
  pipelinesIsFetching,
  pipelinesIsSuccess,
  onRetryPipelines,
  pipelineNameById,
  smtpConfigured,
  smtpIsSuccess,
  canConfigureSmtp = false,
  configureSmtpButtonRef,
  onOpenSmtpDialog,
  onEditingChannelIdChange,
  onRegisterDirtyGuard,
  onRequestNavigation,
}: ChannelEditorFormProps) {
  const createChannel = useCreateNotificationChannel();
  const updateChannel = useUpdateNotificationChannel();
  const testChannelDraft = useTestNotificationChannelDraft();

  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const recipientInputRef = useRef<HTMLInputElement | null>(null);
  const pipelinesFieldsetRef = useRef<HTMLFieldSetElement | null>(null);
  const eventsGroupRef = useRef<HTMLFieldSetElement | null>(null);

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
  const [formFeedback, setFormFeedback] = useState<FeedbackMessage | null>(null);
  const [createSecretTarget, setCreateSecretTarget] = useState<
    'webhook' | { kind: 'custom_header'; rowId: string } | null
  >(null);

  const showInlineSmtpWarning =
    canConfigureSmtp && kind === 'email' && smtpIsSuccess && !smtpConfigured;
  const armInlineSmtpBannerFocusRestore = useDismissFocusRestore({
    isVisible: showInlineSmtpWarning,
    returnFocusRef: configureSmtpButtonRef,
  });

  const webhookSigningSecrets = useMemo(
    () => secrets.filter((sec) => sec.purpose === 'webhook_signing'),
    [secrets],
  );
  const trimmedSecretId = secretId.trim();
  const selectedWebhookSecret =
    trimmedSecretId !== '' ? secrets.find((sec) => sec.id === trimmedSecretId) : undefined;
  const hasSelectedSecretInList =
    trimmedSecretId === '' || webhookSigningSecrets.some((sec) => sec.id === trimmedSecretId);
  const legacySelectedSecret = !hasSelectedSecretInList ? selectedWebhookSecret : undefined;

  const unresolvedPipelineIds = useMemo(() => {
    if (canReadCatalog) {
      if (!pipelinesIsSuccess) {
        return [];
      }
      return selectedPipelineIds.filter((pid) => !pipelineNameById.has(pid));
    }
    return selectedPipelineIds;
  }, [canReadCatalog, pipelinesIsSuccess, selectedPipelineIds, pipelineNameById]);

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

  const isWebhookEndpointLocked =
    !canManageKeys &&
    editingId !== null &&
    editBaseline?.kind === 'generic_webhook' &&
    (Boolean(editBaseline?.secretId) || Boolean(editBaseline?.hasBoundHeaderSecrets));
  const isWebhookSecretLocked = !canManageKeys;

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
    onEditingChannelIdChange(null);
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
  }, [cancelPendingFieldFocus, webhookRowFocusHandoff, onEditingChannelIdChange]);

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
      onEditingChannelIdChange(channel.id);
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
    [cancelPendingFieldFocus, webhookRowFocusHandoff, onEditingChannelIdChange],
  );

  const guardAction = useCallback(
    (action: () => void) => {
      if (onRequestNavigation) {
        onRequestNavigation(action);
      } else {
        action();
      }
    },
    [onRequestNavigation],
  );

  const resetFormToNew = useCallback(() => {
    guardAction(resetFormToNewRaw);
  }, [guardAction, resetFormToNewRaw]);

  const loadChannelForEdit = useCallback(
    (channel: NotificationChannel) => {
      if (editingId === channel.id) {
        nameInputRef.current?.focus();
        return;
      }
      guardAction(() => loadChannelForEditRaw(channel));
    },
    [editingId, guardAction, loadChannelForEditRaw],
  );

  useImperativeHandle(
    editorRef,
    () => ({
      loadChannel: loadChannelForEdit,
      resetToNew: resetFormToNew,
      syncChannelEnabled(channelId: string, nextEnabled: boolean) {
        if (editingId === channelId) {
          setEnabled(nextEnabled);
          setEditBaseline((prev) => (prev ? { ...prev, enabled: nextEnabled } : prev));
        }
      },
      handleChannelDeleted(channelId: string) {
        if (editingId === channelId) {
          resetFormToNewRaw();
        }
      },
      armInlineSmtpBannerFocusRestore,
    }),
    [
      loadChannelForEdit,
      resetFormToNew,
      editingId,
      resetFormToNewRaw,
      armInlineSmtpBannerFocusRestore,
    ],
  );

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
    <>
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
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-1 rounded-xl bg-slate-100 p-1">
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
                className={`inline-flex min-w-0 items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-semibold transition-colors ${
                  kind === 'slack_webhook'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900 disabled:hover:text-slate-600 aria-disabled:hover:text-slate-600'
                }`}
              >
                <MessageSquare className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 leading-snug text-center">Slack webhook</span>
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
                className={`inline-flex min-w-0 items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-semibold transition-colors ${
                  kind === 'generic_webhook'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900 disabled:hover:text-slate-600 aria-disabled:hover:text-slate-600'
                }`}
              >
                <Globe className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 leading-snug text-center">Generic HTTPS</span>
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
                className={`inline-flex min-w-0 items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-semibold transition-colors ${
                  kind === 'email'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900 disabled:hover:text-slate-600 aria-disabled:hover:text-slate-600'
                }`}
              >
                <Mail className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 leading-snug text-center">Email</span>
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
                              disabledReason={
                                !canManageKeys
                                  ? 'Creating secrets requires keys:manage (Admin role)'
                                  : undefined
                              }
                              onClick={() => setCreateSecretTarget('webhook')}
                              title={
                                canManageKeys
                                  ? 'Create or register a new webhook signing secret'
                                  : undefined
                              }
                              className="shrink-0 whitespace-nowrap"
                            >
                              + New Secret
                            </OutlinedButton>
                          </div>
                          <QueryBackedSelect
                            id="notif-channel-secret"
                            isLoading={keysIsLoading}
                            error={keysError}
                            isFetching={keysIsFetching}
                            onRetry={onRetryKeys}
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
                                {formatSecretOptionLabel(sec)}
                              </option>
                            ))}
                            {!hasSelectedSecretInList && (
                              <option value={trimmedSecretId}>
                                {legacySelectedSecret
                                  ? formatSecretOptionLabel(legacySelectedSecret, {
                                      includePurpose: true,
                                      includeVersion: false,
                                    })
                                  : trimmedSecretId}
                              </option>
                            )}
                          </QueryBackedSelect>
                          <SecretProvenanceSummary secret={selectedWebhookSecret} />
                          <p className="text-[11px] text-slate-500">
                            {isWebhookSecretLocked ? (
                              <>
                                Attaching or changing a signing secret requires{' '}
                                <code className="font-mono">keys:manage</code> (Admin role).
                              </>
                            ) : (
                              <>
                                Select a <code className="font-mono">webhook_signing</code> secret.
                                Adds <code className="font-mono">X-Unbak-Timestamp</code> and{' '}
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
                                <code className="font-mono text-slate-700">keys:manage</code> (Admin
                                role).
                              </>
                            ) : (
                              <>
                                Paste a{' '}
                                <code className="font-mono text-slate-700">webhook_signing</code>{' '}
                                secret UUID from an administrator. Adds{' '}
                                <code className="font-mono text-slate-700">X-Unbak-Timestamp</code>{' '}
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
                              const selectedRowSecret =
                                trimmedRowSecret !== ''
                                  ? secrets.find((sec) => sec.id === trimmedRowSecret)
                                  : undefined;
                              const rowSecretInList =
                                trimmedRowSecret === '' ||
                                webhookSigningSecrets.some((sec) => sec.id === trimmedRowSecret);
                              const legacyRowSecret = !rowSecretInList
                                ? selectedRowSecret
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
                                              isLoading={keysIsLoading}
                                              error={keysError}
                                              isFetching={keysIsFetching}
                                              onRetry={onRetryKeys}
                                              loadingLabel="Loading webhook secrets…"
                                              errorTitle="Could not load webhook secrets"
                                              disabled={isHeaderRowSecretLocked}
                                              invalid={rowErr?.field === 'secret'}
                                              aria-describedby={
                                                rowErr?.field === 'secret' ? rowErrorId : undefined
                                              }
                                              fallbackContent={
                                                trimmedRowSecret !== '' ? (
                                                  <TextInput
                                                    id={customHeaderFieldId(headerRow.id, 'secret')}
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
                                                  {formatSecretOptionLabel(sec)}
                                                </option>
                                              ))}
                                              {!rowSecretInList && (
                                                <option value={trimmedRowSecret}>
                                                  {legacyRowSecret
                                                    ? formatSecretOptionLabel(legacyRowSecret, {
                                                        includePurpose: true,
                                                        includeVersion: false,
                                                      })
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
                                      {canReadKeys && headerRow.mode === 'secret' && (
                                        <SecretProvenanceSummary
                                          secret={selectedRowSecret}
                                          compact
                                          className="mt-1"
                                        />
                                      )}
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
                          <code className="font-mono">X-Unbak-*</code>) cannot be overridden. Secret
                          values are unwrapped only at delivery time.
                        </p>
                      </fieldset>
                    </>
                  ) : (
                    /* Message Body tab */
                    <div className="space-y-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-700">Payload format</span>
                        <div
                          role="group"
                          aria-label="Payload format"
                          className="inline-flex rounded-lg border border-outline bg-slate-100/90 p-0.5"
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
                                ? 'bg-white text-slate-900 shadow-xs ring-1 ring-outline'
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
                                ? 'bg-white text-slate-900 shadow-xs ring-1 ring-outline'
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
                            <code className="font-mono">console_path</code>, and delivery metadata.
                            Switch to <strong>Custom properties</strong> to map keys for PagerDuty,
                            Opsgenie, or custom incident APIs.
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
                                  className="rounded-lg border border-primary bg-indigo-50 px-2 py-1 font-mono text-[11px] font-medium text-indigo-800 hover:bg-indigo-100 focus-ring-visible"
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
                                          className="rounded-lg border border-outline bg-slate-100 px-2 py-1 font-mono text-[11px] font-medium text-slate-700 hover:bg-slate-200 focus-ring-visible"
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
                className={`flex min-h-[42px] flex-wrap items-center gap-1.5 rounded-lg border bg-white px-2.5 py-2 transition-colors focus-within:outline-2 focus-within:outline-offset-2 ${
                  fieldErrors.recipients
                    ? 'border-rose-600 focus-within:border-rose-600 focus-within:outline-rose-600'
                    : 'border-outline focus-within:border-indigo-600 focus-within:outline-indigo-600'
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
              {showInlineSmtpWarning && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900">
                  <span>Workspace SMTP relay is not configured yet.</span>
                  <button
                    type="button"
                    onClick={onOpenSmtpDialog}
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
                    isLoading={pipelinesIsLoading}
                    error={pipelinesError}
                    isFetching={pipelinesIsFetching}
                    onRetry={onRetryPipelines}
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

      <CreateSecretDialog
        open={createSecretTarget !== null}
        defaultPurpose={'webhook_signing' satisfies SecretPurposeValue}
        allowedPurposes={createSecretTarget !== null ? ['webhook_signing'] : undefined}
        title="New Webhook Signing Secret"
        onClose={() => setCreateSecretTarget(null)}
        onCreated={(created) => {
          if (createSecretTarget === 'webhook' && created.purpose === 'webhook_signing') {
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
    </>
  );
});
