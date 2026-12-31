import {
  memo,
  useCallback,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type Ref,
  type RefObject,
  type SubmitEvent,
} from 'react';
import { Lock, Send, Server, TriangleExclamationPoint, X } from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  useClearWorkspaceSmtpSettings,
  useTestWorkspaceSmtpSettings,
  useUpdateWorkspaceSmtpSettings,
} from '../api/hooks';
import type { SecretRef, SmtpTlsMode, WorkspaceSmtpSettings } from '../api/types';
import { CreateSecretDialog } from './CreateSecretDialog';
import {
  ActionButton,
  FormField,
  Heading,
  OutlinedButton,
  Select,
  TextInput,
  focusFieldById,
} from './FormControls';
import { InlineConfirmAction } from './InlineConfirmAction';
import { LiveStatusRegion, LoadingStatus } from './LiveStatusRegion';
import { ModalDialog } from './ModalDialog';
import { QueryBackedSelect } from './PickerQueryState';
import { SecretProvenanceSummary } from './SecretProvenanceSummary';
import { formatSecretOptionLabel, type SecretPurposeValue } from '../lib/secretMetadata';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import {
  formatSmtpTestFeedback,
  isValidEmailAddress,
  smtpTlsModeLabel,
  type FeedbackMessage,
  type SmtpFieldErrors,
  type ValidatedSmtpBasePayload,
} from './notificationChannelHelpers';

export interface WorkspaceSmtpSectionHandle {
  openDialog: () => void;
}

interface SmtpSettingsModalHandle {
  open: (settings: WorkspaceSmtpSettings | undefined) => void;
}

interface SmtpSettingsModalProps {
  modalRef: Ref<SmtpSettingsModalHandle>;
  smtpSettings: WorkspaceSmtpSettings | undefined;
  secrets: readonly SecretRef[];
  keysIsLoading: boolean;
  keysError: unknown;
  keysIsFetching: boolean;
  onRetryKeys: () => void;
  canReadKeys: boolean;
  canManageKeys: boolean;
  activeEmailChannelCount: number;
  totalEmailChannelCount: number;
  configureSmtpButtonRef: RefObject<HTMLButtonElement | null>;
  onSaved: (feedback: FeedbackMessage) => void;
  onCleared: (feedback: FeedbackMessage) => void;
}

const SmtpSettingsModal = memo(function SmtpSettingsModal({
  modalRef,
  smtpSettings,
  secrets,
  keysIsLoading,
  keysError,
  keysIsFetching,
  onRetryKeys,
  canReadKeys,
  canManageKeys,
  activeEmailChannelCount,
  totalEmailChannelCount,
  configureSmtpButtonRef,
  onSaved,
  onCleared,
}: SmtpSettingsModalProps) {
  const updateSmtpSettings = useUpdateWorkspaceSmtpSettings();
  const clearSmtpSettings = useClearWorkspaceSmtpSettings();
  const testSmtpSettings = useTestWorkspaceSmtpSettings();

  const smtpHostInputRef = useRef<HTMLInputElement | null>(null);
  const smtpMutationPendingRef = useRef(false);

  const [smtpDialogOpen, setSmtpDialogOpen] = useState(false);
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState('587');
  const [smtpTlsMode, setSmtpTlsMode] = useState<SmtpTlsMode>('starttls');
  const [smtpFromAddress, setSmtpFromAddress] = useState('');
  const [smtpUsername, setSmtpUsername] = useState('');
  const [smtpSecretId, setSmtpSecretId] = useState('');
  const [smtpTestRecipient, setSmtpTestRecipient] = useState('');
  const [smtpFieldErrors, setSmtpFieldErrors] = useState<SmtpFieldErrors>({});
  const [smtpDialogFeedback, setSmtpDialogFeedback] = useState<FeedbackMessage | null>(null);
  const [createSecretOpen, setCreateSecretOpen] = useState(false);

  useImperativeHandle(
    modalRef,
    () => ({
      open(settings) {
        setSmtpHost(settings?.host ?? '');
        setSmtpPort(String(settings?.port ?? 587));
        setSmtpTlsMode(settings?.tls_mode ?? 'starttls');
        setSmtpFromAddress(settings?.from_address ?? '');
        setSmtpUsername(settings?.username ?? '');
        setSmtpSecretId(settings?.secret_id ?? '');
        setSmtpTestRecipient('');
        setSmtpFieldErrors({});
        setSmtpDialogFeedback(null);
        setSmtpDialogOpen(true);
      },
    }),
    [],
  );

  const isSmtpMutationPending =
    updateSmtpSettings.isPending || clearSmtpSettings.isPending || testSmtpSettings.isPending;

  const hasBoundSmtpSecret = Boolean(smtpSettings?.secret_id);
  const isSmtpEndpointLocked = !canManageKeys && hasBoundSmtpSecret;
  const isSmtpSecretLocked = !canManageKeys;

  const smtpCredentialSecrets = useMemo(
    () => secrets.filter((sec) => sec.purpose === 'smtp_credential'),
    [secrets],
  );
  const trimmedSmtpSecretId = smtpSecretId.trim();
  const selectedSmtpSecret =
    trimmedSmtpSecretId !== '' ? secrets.find((sec) => sec.id === trimmedSmtpSecretId) : undefined;
  const hasSelectedSmtpSecretInList =
    trimmedSmtpSecretId === '' ||
    smtpCredentialSecrets.some((sec) => sec.id === trimmedSmtpSecretId);
  const legacySelectedSmtpSecret = !hasSelectedSmtpSecretInList ? selectedSmtpSecret : undefined;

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
      onSaved({
        kind: 'ok',
        text: `Saved workspace SMTP relay (${saved.host}:${saved.port}, ${smtpTlsModeLabel(saved.tls_mode)}).`,
      });
      setSmtpDialogOpen(false);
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
      onCleared({
        kind: 'ok',
        text: 'Cleared workspace SMTP relay configuration.',
      });
    } catch (err) {
      setSmtpDialogFeedback({ kind: 'err', text: errorMessage(err) });
    } finally {
      smtpMutationPendingRef.current = false;
    }
  };

  return (
    <>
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
                  disabledReason={
                    !canManageKeys
                      ? 'Creating secrets requires keys:manage (Admin role)'
                      : undefined
                  }
                  onClick={() => setCreateSecretOpen(true)}
                  title={
                    canManageKeys
                      ? 'Create or register a new SMTP relay credential secret'
                      : undefined
                  }
                  size="sm"
                  className="shrink-0 whitespace-nowrap"
                >
                  + New Secret
                </OutlinedButton>
              </div>
              <QueryBackedSelect
                id="smtp-relay-secret"
                isLoading={keysIsLoading}
                error={keysError}
                isFetching={keysIsFetching}
                onRetry={onRetryKeys}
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
                    {formatSecretOptionLabel(sec)}
                  </option>
                ))}
                {!hasSelectedSmtpSecretInList && (
                  <option value={trimmedSmtpSecretId}>
                    {legacySelectedSmtpSecret
                      ? formatSecretOptionLabel(legacySelectedSmtpSecret, {
                          includePurpose: true,
                          includeVersion: false,
                        })
                      : trimmedSmtpSecretId}
                  </option>
                )}
              </QueryBackedSelect>
              <SecretProvenanceSummary secret={selectedSmtpSecret} />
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
        open={createSecretOpen}
        defaultPurpose={'smtp_credential' satisfies SecretPurposeValue}
        allowedPurposes={['smtp_credential']}
        title="New SMTP Relay Credential Secret"
        onClose={() => setCreateSecretOpen(false)}
        onCreated={(created) => {
          if (created.purpose === 'smtp_credential') {
            setSmtpSecretId(created.id);
          }
          setCreateSecretOpen(false);
        }}
      />
    </>
  );
});

export interface WorkspaceSmtpSectionProps {
  sectionRef: Ref<WorkspaceSmtpSectionHandle>;
  smtpSettings: WorkspaceSmtpSettings | undefined;
  smtpIsLoading: boolean;
  smtpIsError: boolean;
  smtpIsSuccess: boolean;
  smtpIsFetching: boolean;
  smtpErrorUpdateCount: number;
  onRetrySmtp: () => void;
  secrets: readonly SecretRef[];
  keysIsLoading: boolean;
  keysError: unknown;
  keysIsFetching: boolean;
  onRetryKeys: () => void;
  canReadKeys: boolean;
  canManageKeys: boolean;
  activeEmailChannelCount: number;
  totalEmailChannelCount: number;
  configureSmtpButtonRef: RefObject<HTMLButtonElement | null>;
  onSmtpSaved: () => void;
}

export const WorkspaceSmtpSection = memo(function WorkspaceSmtpSection({
  sectionRef,
  smtpSettings,
  smtpIsLoading,
  smtpIsError,
  smtpIsSuccess,
  smtpIsFetching,
  smtpErrorUpdateCount,
  onRetrySmtp,
  secrets,
  keysIsLoading,
  keysError,
  keysIsFetching,
  onRetryKeys,
  canReadKeys,
  canManageKeys,
  activeEmailChannelCount,
  totalEmailChannelCount,
  configureSmtpButtonRef,
  onSmtpSaved,
}: WorkspaceSmtpSectionProps) {
  const testSavedSmtp = useTestWorkspaceSmtpSettings();
  const smtpModalRef = useRef<SmtpSettingsModalHandle | null>(null);
  const [smtpFeedback, setSmtpFeedback] = useState<FeedbackMessage | null>(null);

  const showSmtpError =
    smtpIsError || (smtpIsFetching && smtpErrorUpdateCount > 0 && !smtpSettings);
  const showSmtpLoading = smtpIsLoading && !showSmtpError;

  const armSmtpRetryFocusRestore = useDismissFocusRestore({
    isVisible: showSmtpError,
    returnFocusRef: configureSmtpButtonRef,
  });

  const openSmtpDialog = useCallback(() => {
    if (!smtpIsSuccess) {
      return;
    }
    smtpModalRef.current?.open(smtpSettings);
  }, [smtpIsSuccess, smtpSettings]);

  useImperativeHandle(
    sectionRef,
    () => ({
      openDialog: openSmtpDialog,
    }),
    [openSmtpDialog],
  );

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
      const res = await testSavedSmtp.mutateAsync({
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

  const handleModalSaved = useCallback(
    (feedback: FeedbackMessage) => {
      onSmtpSaved();
      setSmtpFeedback(feedback);
    },
    [onSmtpSaved],
  );

  const handleModalCleared = useCallback((feedback: FeedbackMessage) => {
    setSmtpFeedback(feedback);
  }, []);

  return (
    <>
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
                  pending={smtpIsFetching}
                  pendingLabel="Retrying…"
                  onClick={() => {
                    armSmtpRetryFocusRestore();
                    onRetrySmtp();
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
                pending={testSavedSmtp.isPending}
                pendingLabel="Testing…"
                disabled={showSmtpLoading || showSmtpError}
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

      <SmtpSettingsModal
        modalRef={smtpModalRef}
        smtpSettings={smtpSettings}
        secrets={secrets}
        keysIsLoading={keysIsLoading}
        keysError={keysError}
        keysIsFetching={keysIsFetching}
        onRetryKeys={onRetryKeys}
        canReadKeys={canReadKeys}
        canManageKeys={canManageKeys}
        activeEmailChannelCount={activeEmailChannelCount}
        totalEmailChannelCount={totalEmailChannelCount}
        configureSmtpButtonRef={configureSmtpButtonRef}
        onSaved={handleModalSaved}
        onCleared={handleModalCleared}
      />
    </>
  );
});
