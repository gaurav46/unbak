import { useRef, useState, type ReactNode, type RefObject } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleExclamationPoint,
  Copy,
  Info,
  Lock,
  ShieldCheck,
  TriangleExclamationPoint,
} from 'lucide-react';
import type { SecretRef, WorkerStatus } from '../api/types';
import { WorkerZoneSelector } from './WorkerZoneSelector';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import {
  ALL_CONNECTOR_SECRET_PURPOSES,
  PG_SSL_MODES,
  SINK_KINDS,
  SOURCE_KINDS,
  SSH_TUNNEL_METHODS,
  allowedConnectorSecretPurposes,
  clearAliasConflict,
  emptyConnectionForm,
  emptySinkForm,
  isPgTlsEnabledSslMode,
  isPgVerifySslMode,
  nextAccountNameForUriChange,
  parseAdvancedJson,
  parseSshTunnelMethod,
  type AzureUriInfo,
  type ConnectionFieldErrors,
  type ConnectionFormState,
  type ObjectStorageFormFields,
  type SinkFieldErrors,
  type SinkFormState,
  type SshTunnelFieldKey,
  type SshTunnelFormFields,
  type UrlAliasConflict,
} from '../lib/connectorFormState';
import { formatSecretPurposeLabel } from '../lib/secretMetadata';
import { S3_SCHEME_RE, parseAzureUri } from '../lib/storageUri';
import { useCopyFeedback } from '../lib/useCopyFeedback';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { FieldError, FormField, OutlinedButton, Select, TextArea, TextInput } from './FormControls';
import { useDisclosureProps } from './useDisclosureProps';
import { LiveStatusRegion } from './LiveStatusRegion';
import { QueryBackedSelect, type PickerQueryStatus } from './PickerQueryState';
import type { ConnectorSecretBaseline } from './useConnectorResourceCrud';

function retainsBaselineSecret(baseline: string | undefined, current: string | undefined): boolean {
  const trimmedBaseline = baseline?.trim() ?? '';
  return trimmedBaseline !== '' && (current?.trim() ?? '') === trimmedBaseline;
}

function computeConnectorSecretLocks(opts: {
  mode: 'add' | 'edit';
  canManageKeys: boolean;
  baselineSecrets?: ConnectorSecretBaseline | null;
  secretId: string;
  sshTunnelSecretId?: string;
  tlsClientSecretId?: string;
}): { isTargetLocked: boolean; isBastionLocked: boolean } {
  if (opts.mode !== 'edit' || opts.canManageKeys || !opts.baselineSecrets) {
    return { isTargetLocked: false, isBastionLocked: false };
  }
  const retainsPrimary = retainsBaselineSecret(opts.baselineSecrets.secretId, opts.secretId);
  const retainsTls = retainsBaselineSecret(
    opts.baselineSecrets.tlsClientSecretId,
    opts.tlsClientSecretId,
  );
  const retainsSsh = retainsBaselineSecret(
    opts.baselineSecrets.sshTunnelSecretId,
    opts.sshTunnelSecretId,
  );
  return {
    isTargetLocked: retainsPrimary || retainsTls || retainsSsh,
    isBastionLocked: retainsSsh,
  };
}

const LOCKED_INPUT_CLASS = 'pr-8 bg-slate-100 text-slate-500 cursor-not-allowed';
const LOCKED_SELECT_CLASS = 'appearance-none pr-8 bg-slate-100 text-slate-500 cursor-not-allowed';

function LockedFieldControl({ locked, children }: { locked: boolean; children: ReactNode }) {
  return (
    <div className="relative mt-1">
      {children}
      {locked && (
        <Lock
          className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500"
          aria-hidden="true"
        />
      )}
    </div>
  );
}

function SecretTargetLockNotice({ active }: { active: boolean }) {
  return (
    <LiveStatusRegion
      tone="warning"
      icon={<Lock className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />}
      message={
        active
          ? 'Target, TLS, and bastion settings are locked while existing secrets are attached. Ask an Admin to update them, or select a different secret below to unlock.'
          : null
      }
      className="rounded-lg border-amber-300/80 px-3.5 py-2.5 text-xs font-normal leading-relaxed text-amber-950"
    />
  );
}

function SecretKeyField({
  id,
  value,
  onChange,
  error,
  clearedSecretNotice,
  canReadKeys,
  canManageKeys,
  keys,
  keysQueryStatus,
  allowedPurposes = ALL_CONNECTOR_SECRET_PURPOSES,
  onCreateSecret,
  label = 'Secret Key',
  fallbackLabel = 'Secret ID (optional UUID)',
  noneLabel = 'None (ambient credentials)',
  hintText,
}: {
  id: string;
  value: string;
  onChange: (next: string) => void;
  error?: string;
  clearedSecretNotice?: string | null;
  canReadKeys: boolean;
  canManageKeys: boolean;
  keys: readonly SecretRef[];
  keysQueryStatus?: PickerQueryStatus;
  allowedPurposes?: readonly string[];
  onCreateSecret?: () => void;
  label?: string;
  fallbackLabel?: string;
  noneLabel?: string;
  hintText?: ReactNode;
}) {
  const allowedKeys = keys.filter((k) => allowedPurposes.includes(k.purpose));
  const selectedKey = value !== '' ? keys.find((k) => k.id === value) : undefined;
  const hasDisallowedSelectedKey = Boolean(
    selectedKey && !allowedPurposes.includes(selectedKey.purpose),
  );
  const hasUnknownSelectedKey = value !== '' && !selectedKey;
  const hint = hintText ?? (
    <>
      Credentials are envelope-encrypted via Keys &amp; Secrets or{' '}
      <code className="font-mono">/api/keys</code> and never stored in config JSON.
    </>
  );

  if (canReadKeys) {
    const hintId = `${id}-hint`;
    const errorId = `${id}-error`;
    const describedBy = [hintId, error ? errorId : undefined].filter(Boolean).join(' ');
    return (
      <div data-guide-section="permissions">
        <label htmlFor={id} className="block text-xs font-medium text-slate-700">
          {label}
        </label>
        <div className="mt-1 flex items-start gap-2">
          <QueryBackedSelect
            id={id}
            isLoading={keysQueryStatus?.isLoading}
            error={keysQueryStatus?.error}
            isFetching={keysQueryStatus?.isFetching}
            onRetry={keysQueryStatus?.onRetry}
            loadingLabel="Loading secrets…"
            errorTitle="Could not load secrets"
            stateClassName="flex-1 min-w-0"
            fallbackContent={
              value.trim() !== '' ? (
                <TextInput
                  id={id}
                  type="text"
                  invalid={Boolean(error)}
                  aria-describedby={describedBy}
                  value={value}
                  onChange={(e) => onChange(e.target.value)}
                  placeholder="e.g. 00000000-0000-4000-8013-000000000001"
                  className="w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                />
              ) : undefined
            }
            invalid={Boolean(error)}
            aria-describedby={describedBy}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            className="flex-1 min-w-0 rounded-md px-2.5 py-1.5 text-sm"
          >
            <option value="">{noneLabel}</option>
            {allowedKeys.map((k) => (
              <option key={k.id} value={k.id}>
                {k.name} ({formatSecretPurposeLabel(k.purpose)} · v{k.version})
              </option>
            ))}
            {hasDisallowedSelectedKey && selectedKey && (
              <option value={selectedKey.id}>
                ⚠ {selectedKey.name} ({formatSecretPurposeLabel(selectedKey.purpose)} · v
                {selectedKey.version} —{' '}
                {allowedPurposes.includes('ssh_tunnel_credential')
                  ? 'not allowed for SSH tunnels'
                  : 'not allowed for connectors'}
                )
              </option>
            )}
            {hasUnknownSelectedKey && <option value={value}>{value}</option>}
          </QueryBackedSelect>
          {onCreateSecret && (
            <OutlinedButton
              disabled={!canManageKeys}
              disabledReason={!canManageKeys ? 'Ask an Admin to create a new secret' : undefined}
              onClick={onCreateSecret}
              title={canManageKeys ? 'Create a new envelope-encrypted secret' : undefined}
              className="shrink-0 whitespace-nowrap"
            >
              + New Secret
            </OutlinedButton>
          )}
        </div>
        <FieldError id={errorId} error={error} />
        <LiveStatusRegion
          tone="warning"
          icon={<Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" aria-hidden="true" />}
          message={clearedSecretNotice ?? null}
          className="mt-1.5 rounded-md border-amber-300 px-2.5 py-2 text-xs font-normal text-amber-900"
        />
        {hasDisallowedSelectedKey && selectedKey ? (
          <p
            id={hintId}
            role="alert"
            className="mt-1.5 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-medium text-amber-800"
          >
            Selected key <span className="font-mono">{selectedKey.name}</span> has purpose{' '}
            <span className="font-medium">{formatSecretPurposeLabel(selectedKey.purpose)}</span> and
            cannot be used as{' '}
            {allowedPurposes.includes('ssh_tunnel_credential')
              ? 'an SSH tunnel credential. Select an SSH tunnel credential key.'
              : allowedPurposes.includes('backup_cert')
                ? 'a connector credential. Select a Connection credential or Backup / TDE certificate key.'
                : 'a connector credential. Select a Connection credential key.'}
          </p>
        ) : (
          <p
            id={hintId}
            className="mt-1.5 rounded-md border border-amber-200/80 bg-amber-50 px-2.5 py-1 text-[11px] text-amber-800"
          >
            {hintText ?? (
              <>
                Credentials are envelope-encrypted via Keys &amp; Secrets or{' '}
                <code className="font-mono">/api/keys</code>. Only connector credential keys can be
                attached, and an Admin can create new credentials.
              </>
            )}
          </p>
        )}
      </div>
    );
  }

  return (
    <div data-guide-section="permissions">
      <FormField id={id} label={fallbackLabel} error={error} hint={hint}>
        {(controlProps) => (
          <TextInput
            {...controlProps}
            type="text"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder="e.g. 00000000-0000-4000-8013-000000000001"
            className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
          />
        )}
      </FormField>
    </div>
  );
}

function SshTunnelSection({
  idPrefix,
  value,
  onChange,
  fieldErrors = {},
  isBastionLocked = false,
  canReadKeys,
  canManageKeys,
  keys,
  keysQueryStatus,
  onCreateSshTunnelSecret,
}: {
  idPrefix: string;
  value: SshTunnelFormFields;
  onChange: (patch: Partial<SshTunnelFormFields>) => void;
  fieldErrors?: Partial<Record<SshTunnelFieldKey, string>>;
  isBastionLocked?: boolean;
  canReadKeys: boolean;
  canManageKeys: boolean;
  keys: readonly SecretRef[];
  keysQueryStatus?: PickerQueryStatus;
  onCreateSshTunnelSecret?: () => void;
}) {
  const isEnabled = value.sshTunnelMethod !== 'none';
  const scanHost = value.sshTunnelHost.trim() || '<host>';
  const scanPort = value.sshTunnelPort.trim() || '22';
  const sshKeyscanCommand = `ssh-keyscan -p ${scanPort} ${scanHost} | ssh-keygen -lf -`;
  const announce = useLiveAnnounce();
  const { status: copyCommandStatus, copy: copyKeyscanCommand } = useCopyFeedback({
    allowExecCommandFallback: true,
    resetStatusOnTimeout: true,
    onSuccess: () => announce('Copied ssh-keyscan command'),
    onError: () => announce('Failed to copy ssh-keyscan command'),
  });
  const isCopyFailed = copyCommandStatus === 'failed';
  const fingerprintHelperId = `${idPrefix}-ssh-tunnel-fingerprint-helper`;

  return (
    <div
      data-guide-section="ssh"
      className="rounded-lg border border-slate-200 bg-white/80 p-3.5 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <ShieldCheck className="h-3.5 w-3.5 text-indigo-600 shrink-0" aria-hidden="true" />
          <span className="text-xs font-semibold text-slate-800">SSH Tunnel</span>
        </div>
        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600">
          Bastion Routing
        </span>
      </div>

      <FormField id={`${idPrefix}-ssh-tunnel-method`} label="SSH Tunnel Method">
        {(controlProps) => (
          <LockedFieldControl locked={isBastionLocked}>
            <Select
              {...controlProps}
              disabled={isBastionLocked}
              value={value.sshTunnelMethod}
              onChange={(e) => onChange({ sshTunnelMethod: parseSshTunnelMethod(e.target.value) })}
              className={`w-full rounded-md px-2.5 py-1.5 text-sm ${
                isBastionLocked ? LOCKED_SELECT_CLASS : ''
              }`}
            >
              {SSH_TUNNEL_METHODS.map((method) => (
                <option key={method.value} value={method.value}>
                  {method.label}
                </option>
              ))}
            </Select>
          </LockedFieldControl>
        )}
      </FormField>

      {isEnabled && (
        <div className="space-y-3 pt-1">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <FormField
              id={`${idPrefix}-ssh-tunnel-host`}
              label="Tunnel Host"
              error={fieldErrors.sshTunnelHost}
            >
              {(controlProps) => (
                <LockedFieldControl locked={isBastionLocked}>
                  <TextInput
                    {...controlProps}
                    type="text"
                    required
                    disabled={isBastionLocked}
                    value={value.sshTunnelHost}
                    onChange={(e) => onChange({ sshTunnelHost: e.target.value })}
                    placeholder="bastion.prod.example.com"
                    className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                      isBastionLocked ? LOCKED_INPUT_CLASS : ''
                    }`}
                  />
                </LockedFieldControl>
              )}
            </FormField>
            <FormField
              id={`${idPrefix}-ssh-tunnel-port`}
              label="Tunnel Port"
              error={fieldErrors.sshTunnelPort}
            >
              {(controlProps) => (
                <LockedFieldControl locked={isBastionLocked}>
                  <TextInput
                    {...controlProps}
                    type="text"
                    inputMode="numeric"
                    disabled={isBastionLocked}
                    value={value.sshTunnelPort}
                    onChange={(e) => onChange({ sshTunnelPort: e.target.value })}
                    placeholder="22"
                    className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                      isBastionLocked ? LOCKED_INPUT_CLASS : ''
                    }`}
                  />
                </LockedFieldControl>
              )}
            </FormField>
            <FormField
              id={`${idPrefix}-ssh-tunnel-user`}
              label="Tunnel User"
              error={fieldErrors.sshTunnelUser}
            >
              {(controlProps) => (
                <LockedFieldControl locked={isBastionLocked}>
                  <TextInput
                    {...controlProps}
                    type="text"
                    required
                    disabled={isBastionLocked}
                    value={value.sshTunnelUser}
                    onChange={(e) => onChange({ sshTunnelUser: e.target.value })}
                    placeholder="unbak-tunnel"
                    className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                      isBastionLocked ? LOCKED_INPUT_CLASS : ''
                    }`}
                  />
                </LockedFieldControl>
              )}
            </FormField>
          </div>

          <div>
            <FormField
              id={`${idPrefix}-ssh-tunnel-fingerprint`}
              label="Host Key Fingerprint"
              error={fieldErrors.sshTunnelHostKeyFingerprint}
              extraDescribedBy={fingerprintHelperId}
            >
              {(controlProps) => (
                <LockedFieldControl locked={isBastionLocked}>
                  <TextInput
                    {...controlProps}
                    type="text"
                    required
                    disabled={isBastionLocked}
                    value={value.sshTunnelHostKeyFingerprint}
                    onChange={(e) => onChange({ sshTunnelHostKeyFingerprint: e.target.value })}
                    placeholder="SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU"
                    className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                      isBastionLocked ? LOCKED_INPUT_CLASS : ''
                    }`}
                  />
                </LockedFieldControl>
              )}
            </FormField>
            <div
              id={fingerprintHelperId}
              className="mt-1.5 flex items-center justify-between gap-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px] text-slate-600"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="text-slate-500">Fetch SHA256 fingerprint:</div>
                <code className="block font-mono text-slate-800 wrap-break-word">
                  {sshKeyscanCommand}
                </code>
              </div>
              <button
                type="button"
                onClick={() => void copyKeyscanCommand(sshKeyscanCommand)}
                aria-label={
                  copyCommandStatus === 'copied'
                    ? 'Copied ssh-keyscan command'
                    : isCopyFailed
                      ? 'Failed to copy ssh-keyscan command'
                      : 'Copy ssh-keyscan command'
                }
                className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium focus-ring-visible transition-colors ${
                  isCopyFailed
                    ? 'border-rose-400 bg-rose-50 text-rose-700 hover:bg-rose-100'
                    : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                {copyCommandStatus === 'copied' ? (
                  <Check className="h-3 w-3 text-emerald-700" aria-hidden="true" />
                ) : isCopyFailed ? (
                  <CircleExclamationPoint className="h-3 w-3 text-rose-700" aria-hidden="true" />
                ) : (
                  <Copy className="h-3 w-3 text-slate-500" aria-hidden="true" />
                )}
                <span>
                  {copyCommandStatus === 'copied'
                    ? 'Copied'
                    : isCopyFailed
                      ? 'Copy failed'
                      : 'Copy'}
                </span>
              </button>
            </div>
          </div>

          <SecretKeyField
            id={`${idPrefix}-ssh-tunnel-secret`}
            value={value.sshTunnelSecretId}
            onChange={(sshTunnelSecretId) => onChange({ sshTunnelSecretId })}
            error={fieldErrors.sshTunnelSecretId}
            canReadKeys={canReadKeys}
            canManageKeys={canManageKeys}
            keys={keys}
            keysQueryStatus={keysQueryStatus}
            allowedPurposes={['ssh_tunnel_credential']}
            onCreateSecret={onCreateSshTunnelSecret}
            label="SSH Tunnel Secret"
            fallbackLabel="SSH Tunnel Secret ID (UUID)"
            noneLabel="Select an SSH tunnel secret…"
            hintText="SSH private keys and bastion passwords are encrypted before storage and unwrapped only on worker nodes when opening the tunnel."
          />
        </div>
      )}
    </div>
  );
}

function AdvancedJsonDisclosure({
  id,
  value,
  onChange,
  error,
  placeholder,
}: {
  id: string;
  value: string;
  onChange: (next: string) => void;
  error?: string;
  placeholder: string;
}) {
  const [open, setOpen] = useState(() => value.trim().length > 0);
  const isOpen = open || Boolean(error);
  const { triggerProps, panelProps } = useDisclosureProps({ open: isOpen });
  const parsed = parseAdvancedJson(value);
  const customKeyCount = parsed.value ? Object.keys(parsed.value).length : 0;

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          {...triggerProps}
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900"
        >
          {isOpen ? (
            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          Advanced JSON (optional, no secrets)
        </button>
        {customKeyCount > 0 && (
          <span className="text-[11px] font-medium text-slate-500">
            {customKeyCount} custom {customKeyCount === 1 ? 'key' : 'keys'}
          </span>
        )}
      </div>
      {isOpen && (
        <div {...panelProps} className="mt-2">
          <FormField
            id={id}
            label="Advanced JSON (optional, no secrets)"
            srOnlyLabel
            hint="Deleting a key here removes it on save."
            error={error}
          >
            {(controlProps) => (
              <TextArea
                {...controlProps}
                rows={2}
                value={value}
                onChange={(e) => onChange(e.target.value)}
                placeholder={placeholder}
                className="w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
              />
            )}
          </FormField>
        </div>
      )}
    </div>
  );
}

function PostgresTlsPanel({
  idPrefix,
  sslMode,
  caCertificate,
  tlsClientSecretId,
  caCertificateError,
  tlsClientSecretIdError,
  canReadKeys,
  canManageKeys,
  keys,
  keysQueryStatus,
  onChangeCaCertificate,
  onChangeTlsClientSecretId,
  onCreateTlsSecret,
}: {
  idPrefix: string;
  sslMode: string;
  caCertificate: string;
  tlsClientSecretId: string;
  caCertificateError?: string;
  tlsClientSecretIdError?: string;
  canReadKeys: boolean;
  canManageKeys: boolean;
  keys: readonly SecretRef[];
  keysQueryStatus?: PickerQueryStatus;
  onChangeCaCertificate: (next: string) => void;
  onChangeTlsClientSecretId: (next: string) => void;
  onCreateTlsSecret?: () => void;
}) {
  const caId = `${idPrefix}-ca-certificate`;
  const caHintId = `${caId}-hint`;
  const caErrorId = `${caId}-error`;
  const tlsSecretId = `${idPrefix}-tls-client-secret`;
  const tlsSecretErrorId = `${tlsSecretId}-error`;
  const tlsSecretWarningId = `${tlsSecretId}-warning`;
  const isCaRequired = isPgVerifySslMode(sslMode);
  const caDescribedBy = [caHintId, caCertificateError ? caErrorId : null].filter(Boolean).join(' ');
  const tlsKeys = keys.filter((k) => k.purpose === 'tls_client_cert');
  const selectedTlsKey =
    tlsClientSecretId !== '' ? keys.find((k) => k.id === tlsClientSecretId) : undefined;
  const hasUnknownSelectedTlsKey = tlsClientSecretId !== '' && !selectedTlsKey;
  const hasDisallowedSelectedTlsKey = Boolean(
    selectedTlsKey && selectedTlsKey.purpose !== 'tls_client_cert',
  );
  const hasValidSelectedTlsKey = Boolean(
    selectedTlsKey && selectedTlsKey.purpose === 'tls_client_cert',
  );
  const selectedSecretLabel = selectedTlsKey?.name ?? (tlsClientSecretId.trim() || null);
  const [mtlsOpen, setMtlsOpen] = useState(() => tlsClientSecretId.trim().length > 0);
  const isMtlsOpen = mtlsOpen || Boolean(tlsClientSecretIdError) || hasDisallowedSelectedTlsKey;
  const { triggerProps: mtlsTriggerProps, panelProps: mtlsPanelProps } = useDisclosureProps({
    open: isMtlsOpen,
  });
  const showDisallowedWarning = hasDisallowedSelectedTlsKey && !tlsClientSecretIdError;
  const tlsSelectDescribedBy =
    [
      tlsClientSecretIdError ? tlsSecretErrorId : null,
      showDisallowedWarning ? tlsSecretWarningId : null,
    ]
      .filter(Boolean)
      .join(' ') || undefined;

  return (
    <div
      data-guide-section="tls"
      className="sm:col-span-2 rounded-lg border border-slate-200 bg-white p-3.5 space-y-3"
    >
      <div>
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={caId} className="block text-xs font-medium text-slate-700">
            CA Certificate (PEM)
          </label>
          <span className="rounded bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700">
            {isCaRequired ? `Required for ${sslMode}` : `Optional for ${sslMode}`}
          </span>
        </div>
        <TextArea
          id={caId}
          rows={4}
          required={isCaRequired}
          spellCheck={false}
          invalid={Boolean(caCertificateError)}
          aria-describedby={caDescribedBy}
          value={caCertificate}
          onChange={(e) => onChangeCaCertificate(e.target.value)}
          placeholder={'-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----'}
          className="mt-1.5 w-full rounded-md px-2.5 py-1.5 font-mono text-xs resize-y"
        />
        <p id={caHintId} className="mt-1 text-[11px] text-slate-500">
          {isCaRequired
            ? 'Paste one or more PEM-encoded CA certificates. Private keys are rejected.'
            : 'Leave blank to use WebPKI roots. Private keys are rejected.'}
        </p>
        <FieldError id={caErrorId} error={caCertificateError} />
      </div>

      <div className="border-t border-slate-200 pt-2.5">
        <button
          {...mtlsTriggerProps}
          type="button"
          onClick={() => setMtlsOpen((prev) => !prev)}
          className="w-full flex items-center justify-between gap-2 text-left rounded-md py-1 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-indigo-600 focus-visible:outline-offset-2 transition-colors"
        >
          <div className="min-w-0">
            <div className="text-xs font-medium text-slate-800">
              Client authentication (mTLS, optional)
            </div>
            <div className="text-[11px] text-slate-500">
              Attach an envelope-encrypted client certificate secret
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {selectedSecretLabel && (
              <span
                title={selectedSecretLabel}
                className={`max-w-[180px] truncate rounded-full border px-2 py-0.5 font-mono text-[11px] font-medium ${
                  hasDisallowedSelectedTlsKey
                    ? 'border-amber-300 bg-amber-50 text-amber-800'
                    : 'border-slate-200 bg-slate-100 text-slate-700'
                }`}
              >
                {selectedSecretLabel}
              </span>
            )}
            {isMtlsOpen ? (
              <ChevronDown className="h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
            ) : (
              <ChevronRight className="h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
            )}
          </div>
        </button>

        {isMtlsOpen && (
          <div {...mtlsPanelProps} className="mt-2.5">
            {canReadKeys ? (
              <div>
                <label htmlFor={tlsSecretId} className="block text-xs font-medium text-slate-700">
                  TLS Client Certificate Secret
                </label>
                <div className="mt-1 flex items-start gap-2">
                  <QueryBackedSelect
                    id={tlsSecretId}
                    isLoading={keysQueryStatus?.isLoading}
                    error={keysQueryStatus?.error}
                    isFetching={keysQueryStatus?.isFetching}
                    onRetry={keysQueryStatus?.onRetry}
                    loadingLabel="Loading TLS certificate secrets…"
                    errorTitle="Could not load TLS certificate secrets"
                    stateClassName="flex-1 min-w-0"
                    fallbackContent={
                      tlsClientSecretId.trim() !== '' ? (
                        <TextInput
                          id={tlsSecretId}
                          type="text"
                          invalid={Boolean(tlsClientSecretIdError)}
                          aria-describedby={tlsSelectDescribedBy}
                          value={tlsClientSecretId}
                          onChange={(e) => onChangeTlsClientSecretId(e.target.value)}
                          placeholder="e.g. 00000000-0000-4000-8013-000000000002"
                          className="w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                        />
                      ) : undefined
                    }
                    invalid={Boolean(tlsClientSecretIdError)}
                    aria-describedby={tlsSelectDescribedBy}
                    value={tlsClientSecretId}
                    onChange={(e) => onChangeTlsClientSecretId(e.target.value)}
                    className="flex-1 min-w-0 rounded-md px-2.5 py-1.5 text-sm"
                  >
                    <option value="">None (server TLS only)</option>
                    {tlsKeys.map((k) => (
                      <option key={k.id} value={k.id}>
                        {k.name} ({formatSecretPurposeLabel(k.purpose)} · v{k.version})
                      </option>
                    ))}
                    {hasDisallowedSelectedTlsKey && selectedTlsKey && (
                      <option value={selectedTlsKey.id}>
                        ⚠ {selectedTlsKey.name} ({formatSecretPurposeLabel(selectedTlsKey.purpose)}{' '}
                        · v{selectedTlsKey.version} — not a TLS client certificate)
                      </option>
                    )}
                    {hasUnknownSelectedTlsKey && (
                      <option value={tlsClientSecretId}>{tlsClientSecretId}</option>
                    )}
                  </QueryBackedSelect>
                  {onCreateTlsSecret && (
                    <OutlinedButton
                      disabled={!canManageKeys}
                      disabledReason={
                        !canManageKeys ? 'Ask an Admin to create a new mTLS secret' : undefined
                      }
                      onClick={onCreateTlsSecret}
                      title={
                        canManageKeys
                          ? 'Create a new envelope-encrypted mTLS client certificate secret'
                          : undefined
                      }
                      className="shrink-0 whitespace-nowrap"
                    >
                      + New mTLS Secret
                    </OutlinedButton>
                  )}
                </div>
                <FieldError id={tlsSecretErrorId} error={tlsClientSecretIdError} />
                {showDisallowedWarning && selectedTlsKey && (
                  <p
                    id={tlsSecretWarningId}
                    role="alert"
                    className="mt-1.5 flex items-start gap-1.5 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-[11px] font-medium text-amber-800"
                  >
                    <TriangleExclamationPoint
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                      aria-hidden="true"
                    />
                    <span>
                      Selected key <span className="font-mono">{selectedTlsKey.name}</span> has
                      purpose{' '}
                      <span className="font-medium">
                        {formatSecretPurposeLabel(selectedTlsKey.purpose)}
                      </span>{' '}
                      and cannot be used for PostgreSQL mTLS. Select a TLS client certificate
                      secret.
                    </span>
                  </p>
                )}
                <div role="status" aria-live="polite" aria-atomic="true">
                  {hasValidSelectedTlsKey && !tlsClientSecretIdError && (
                    <p className="mt-1.5 flex items-center gap-1.5 text-[11px] font-medium text-emerald-700">
                      <CircleCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        Valid tls_client_cert secret — preserved on save for sslmode={sslMode}
                      </span>
                    </p>
                  )}
                </div>
              </div>
            ) : (
              <FormField
                id={tlsSecretId}
                label="TLS Client Certificate Secret ID (optional UUID)"
                error={tlsClientSecretIdError}
              >
                {(controlProps) => (
                  <TextInput
                    {...controlProps}
                    type="text"
                    value={tlsClientSecretId}
                    onChange={(e) => onChangeTlsClientSecretId(e.target.value)}
                    placeholder="e.g. 00000000-0000-4000-8013-000000000002"
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                  />
                )}
              </FormField>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function ConnectorTailFields(props: {
  idPrefix: string;
  targetKind: 'connection' | 'sink';
  showSshTunnel: boolean;
  isBastionLocked?: boolean;
  advancedJsonPlaceholder: string;
  value: SshTunnelFormFields & {
    kind: string;
    advancedJson: string;
    secretId: string;
    workerZone?: string | null;
  };
  onPatch: (
    patch: Partial<
      SshTunnelFormFields & {
        advancedJson: string;
        secretId: string;
        workerZone?: string | null;
      }
    >,
  ) => void;
  fieldErrors: Partial<Record<'advancedJson' | 'secretId' | SshTunnelFieldKey, string>>;
  clearedSecretNotice?: string | null;
  canReadKeys: boolean;
  canManageKeys: boolean;
  keys: readonly SecretRef[];
  keysQueryStatus?: PickerQueryStatus;
  workers?: readonly WorkerStatus[];
  workersLoaded?: boolean;
  onCreateSecret?: () => void;
  onCreateSshTunnelSecret?: () => void;
}) {
  const {
    idPrefix,
    targetKind,
    showSshTunnel,
    isBastionLocked = false,
    advancedJsonPlaceholder,
    value,
    onPatch,
    fieldErrors,
    clearedSecretNotice,
    workers,
    workersLoaded,
    onCreateSecret,
    onCreateSshTunnelSecret,
    ...keyAccess
  } = props;
  return (
    <>
      {showSshTunnel && (
        <SshTunnelSection
          {...keyAccess}
          idPrefix={idPrefix}
          value={value}
          onChange={onPatch}
          fieldErrors={fieldErrors}
          isBastionLocked={isBastionLocked}
          onCreateSshTunnelSecret={onCreateSshTunnelSecret}
        />
      )}
      <WorkerZoneSelector
        id={`${idPrefix}-worker-zone`}
        testIdPrefix={`${idPrefix}-worker-zone`}
        value={value.workerZone ?? null}
        onChange={(workerZone) => onPatch({ workerZone })}
        workers={workers}
        workersLoaded={workersLoaded ?? workers !== undefined}
        hint={
          targetKind === 'connection'
            ? 'Routes connection probes and snapshot discovery scans strictly to workers in this zone.'
            : 'Routes sink connectivity probes strictly to workers in this zone.'
        }
      />
      <AdvancedJsonDisclosure
        id={`${idPrefix}-advanced-json`}
        value={value.advancedJson}
        onChange={(advancedJson) => onPatch({ advancedJson })}
        error={fieldErrors.advancedJson}
        placeholder={advancedJsonPlaceholder}
      />
      <SecretKeyField
        {...keyAccess}
        id={`${idPrefix}-secret`}
        value={value.secretId}
        onChange={(secretId) => onPatch({ secretId })}
        error={fieldErrors.secretId}
        clearedSecretNotice={clearedSecretNotice}
        allowedPurposes={allowedConnectorSecretPurposes(targetKind, value.kind)}
        onCreateSecret={onCreateSecret}
      />
    </>
  );
}

function UrlAliasConflictNotice({
  conflict,
  onSelectValue,
  returnFocusRef,
  disabled = false,
}: {
  conflict?: UrlAliasConflict;
  onSelectValue: (nextValue: string) => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  disabled?: boolean;
}) {
  const armFocusRestore = useDismissFocusRestore({
    isVisible: Boolean(conflict),
    returnFocusRef,
    restoreOnUnmount: true,
  });

  const handleSelectValue = (nextValue: string) => {
    if (disabled) return;
    armFocusRestore();
    onSelectValue(nextValue);
  };

  return (
    <LiveStatusRegion
      tone="warning"
      icon={
        <TriangleExclamationPoint
          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
          aria-hidden="true"
        />
      }
      message={
        conflict
          ? `Saved config has conflicting ${conflict.canonicalKey} and ${conflict.aliasKey} values. Choose one or edit the field below before saving.`
          : null
      }
      className="mb-1.5 rounded-md border-amber-300 px-2.5 py-2 text-[11px] font-medium text-amber-900"
    >
      {conflict && (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          <button
            type="button"
            disabled={disabled}
            onClick={() => handleSelectValue(conflict.canonicalValue)}
            className="rounded border border-amber-400/80 bg-white px-2 py-0.5 font-mono text-[11px] font-normal text-amber-950 hover:bg-amber-100 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            Use {conflict.canonicalKey}: {conflict.canonicalValue}
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => handleSelectValue(conflict.aliasValue)}
            className="rounded border border-amber-400/80 bg-white px-2 py-0.5 font-mono text-[11px] font-normal text-amber-950 hover:bg-amber-100 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            Use {conflict.aliasKey}: {conflict.aliasValue}
          </button>
        </div>
      )}
    </LiveStatusRegion>
  );
}

function useConnectorKindChange<
  TForm extends SshTunnelFormFields & {
    name: string;
    kind: string;
    secretId: string;
    advancedJson: string;
  },
>(opts: {
  targetKind: 'connection' | 'sink';
  value: TForm;
  onChange: (next: TForm) => void;
  isTargetLocked: boolean;
  keys: readonly SecretRef[];
  createEmptyForm: (kind: string) => TForm;
  kindOptions: readonly { readonly value: string; readonly label: string }[];
}) {
  const [clearedSecretNotice, setClearedSecretNotice] = useState<string | null>(null);
  const { targetKind, value, onChange, isTargetLocked, keys, createEmptyForm, kindOptions } = opts;

  const handleKindChange = (nextKind: string) => {
    if (isTargetLocked || nextKind === value.kind) return;
    const nextForm = createEmptyForm(nextKind);
    nextForm.name = value.name;
    const selectedKey =
      value.secretId.trim() !== '' ? keys.find((k) => k.id === value.secretId) : undefined;
    const allowed = allowedConnectorSecretPurposes(targetKind, nextKind);
    if (selectedKey && !allowed.includes(selectedKey.purpose)) {
      nextForm.secretId = '';
      const nextKindLabel = kindOptions.find((k) => k.value === nextKind)?.label ?? nextKind;
      const purposeLabel = formatSecretPurposeLabel(selectedKey.purpose);
      setClearedSecretNotice(
        `Previous ${purposeLabel} secret (${selectedKey.name}) was cleared because ${nextKindLabel} does not accept ${purposeLabel}.`,
      );
    } else {
      nextForm.secretId = value.secretId;
      setClearedSecretNotice(null);
    }
    onChange(nextForm);
  };

  const handleTailPatch = (
    patch: Partial<SshTunnelFormFields & { advancedJson: string; secretId: string }>,
  ) => {
    if ('secretId' in patch && patch.secretId) setClearedSecretNotice(null);
    onChange({ ...value, ...patch });
  };

  return {
    handleKindChange,
    handleTailPatch,
    clearedSecretNotice: value.secretId === '' ? clearedSecretNotice : null,
  };
}

function AzureAccountDetectionStatus({ account }: { account: string | null }) {
  return (
    <div role="status" aria-live="polite" aria-atomic="true">
      {account && (
        <p className="mt-1.5 text-xs text-emerald-700">
          Detected Azure storage account: <code className="font-mono font-semibold">{account}</code>{' '}
          (from URI authority).
        </p>
      )}
    </div>
  );
}

function AzureStorageAccountField(props: {
  idPrefix: string;
  azureAccount: string | null;
  value: ObjectStorageFormFields;
  onChange: (accountName: string) => void;
  error?: string;
  locked: boolean;
}) {
  return (
    <FormField
      id={`${props.idPrefix}-account-name`}
      label="Storage Account Name"
      error={props.error}
      hint="Optional when embedded in abfss:// URI; required for az:// without a custom endpoint."
    >
      {(controlProps) => (
        <LockedFieldControl locked={props.locked}>
          <TextInput
            {...controlProps}
            type="text"
            required={!props.value.endpointUrl.trim() && !props.azureAccount}
            disabled={props.locked}
            value={props.value.accountName}
            onChange={(e) => props.onChange(e.target.value)}
            placeholder={props.azureAccount ?? 'prodstorage01'}
            className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
              props.locked ? LOCKED_INPUT_CLASS : ''
            }`}
          />
        </LockedFieldControl>
      )}
    </FormField>
  );
}

function ObjectStorageEndpointField(props: {
  idPrefix: string;
  value: ObjectStorageFormFields;
  azureUri: AzureUriInfo;
  onChange: (endpointUrl: string) => void;
  error?: string;
  inputRef: RefObject<HTMLInputElement | null>;
  locked: boolean;
  className?: string;
}) {
  const placeholder = props.azureUri.isAzure
    ? `https://${
        props.azureUri.account || props.value.accountName.trim() || 'prodstorage01'
      }.blob.core.windows.net`
    : 'https://s3.synthetic.example';
  return (
    <div className={props.className}>
      <UrlAliasConflictNotice
        conflict={props.value.aliasConflicts?.endpointUrl}
        returnFocusRef={props.inputRef}
        disabled={props.locked}
        onSelectValue={props.onChange}
      />
      <FormField
        id={`${props.idPrefix}-endpoint-url`}
        label="Endpoint URL (optional)"
        error={props.error}
      >
        {(controlProps) => (
          <LockedFieldControl locked={props.locked}>
            <TextInput
              {...controlProps}
              ref={props.inputRef}
              type="text"
              disabled={props.locked}
              value={props.value.endpointUrl}
              onChange={(e) => props.onChange(e.target.value)}
              placeholder={placeholder}
              className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                props.locked ? LOCKED_INPUT_CLASS : ''
              }`}
            />
          </LockedFieldControl>
        )}
      </FormField>
    </div>
  );
}

function ObjectStorageRegionField(props: {
  idPrefix: string;
  value: string;
  onChange: (region: string) => void;
  locked: boolean;
}) {
  return (
    <FormField id={`${props.idPrefix}-region`} label="Region (optional)">
      {(controlProps) => (
        <LockedFieldControl locked={props.locked}>
          <TextInput
            {...controlProps}
            type="text"
            disabled={props.locked}
            value={props.value}
            onChange={(e) => props.onChange(e.target.value)}
            placeholder="us-east-1"
            className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
              props.locked ? LOCKED_INPUT_CLASS : ''
            }`}
          />
        </LockedFieldControl>
      )}
    </FormField>
  );
}

export function ConnectionStructuredFields({
  mode = 'add',
  baselineSecrets,
  idPrefix,
  value,
  onChange,
  fieldErrors = {},
  onCreateTlsSecret,
  ...tailKeyProps
}: {
  mode?: 'add' | 'edit';
  baselineSecrets?: ConnectorSecretBaseline | null;
  idPrefix: string;
  value: ConnectionFormState;
  onChange: (next: ConnectionFormState) => void;
  fieldErrors?: ConnectionFieldErrors;
  canReadKeys: boolean;
  canManageKeys: boolean;
  keys: readonly SecretRef[];
  keysQueryStatus?: PickerQueryStatus;
  workers?: readonly WorkerStatus[];
  workersLoaded?: boolean;
  onCreateSecret?: () => void;
  onCreateSshTunnelSecret?: () => void;
  onCreateTlsSecret?: () => void;
}) {
  const endpointUrlInputRef = useRef<HTMLInputElement>(null);
  const { isTargetLocked, isBastionLocked } = computeConnectorSecretLocks({
    mode,
    canManageKeys: tailKeyProps.canManageKeys,
    baselineSecrets,
    secretId: value.secretId,
    sshTunnelSecretId: value.sshTunnelSecretId,
    tlsClientSecretId: value.tlsClientSecretId,
  });

  const { handleKindChange, handleTailPatch, clearedSecretNotice } = useConnectorKindChange({
    targetKind: 'connection',
    value,
    onChange,
    isTargetLocked,
    keys: tailKeyProps.keys,
    createEmptyForm: emptyConnectionForm,
    kindOptions: SOURCE_KINDS,
  });

  return (
    <div className="space-y-3">
      <SecretTargetLockNotice active={isTargetLocked} />
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <FormField id={`${idPrefix}-name`} label="Connection Name" error={fieldErrors.name}>
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="text"
              required
              value={value.name}
              onChange={(e) => onChange({ ...value, name: e.target.value })}
              placeholder="e.g. local-clinical-bak"
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
            />
          )}
        </FormField>
        <FormField id={`${idPrefix}-kind`} label="Source Kind">
          {(controlProps) => (
            <LockedFieldControl locked={isTargetLocked}>
              <Select
                {...controlProps}
                disabled={isTargetLocked}
                value={value.kind}
                onChange={(e) => handleKindChange(e.target.value)}
                className={`w-full rounded-md px-2.5 py-1.5 text-sm ${
                  isTargetLocked ? LOCKED_SELECT_CLASS : ''
                }`}
              >
                {SOURCE_KINDS.map((k) => (
                  <option key={k.value} value={k.value}>
                    {k.label}
                  </option>
                ))}
              </Select>
            </LockedFieldControl>
          )}
        </FormField>
      </div>

      {value.kind === 'mssql-bak' ? (
        (() => {
          const azureUri = parseAzureUri(value.uri);
          return (
            <div data-guide-section="network" className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="sm:col-span-2">
                <FormField
                  id={`${idPrefix}-uri`}
                  label="Backup URI"
                  error={fieldErrors.uri}
                  hint={
                    azureUri.account
                      ? undefined
                      : 'Enter a relative path (e.g. sample.bak) or a file:/// URI inside the configured backup directory. Cloud URIs and PostgreSQL discovery are not yet enabled on workers.'
                  }
                >
                  {(controlProps) => (
                    <LockedFieldControl locked={isTargetLocked}>
                      <TextInput
                        {...controlProps}
                        type="text"
                        required
                        disabled={isTargetLocked}
                        value={value.uri}
                        onChange={(e) => {
                          const nextUri = e.target.value;
                          onChange({
                            ...value,
                            uri: nextUri,
                            accountName: nextAccountNameForUriChange(
                              value.uri,
                              nextUri,
                              value.accountName,
                            ),
                          });
                        }}
                        placeholder="sample.bak or file:///var/lib/unbak/backups/sample.bak"
                        className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                          isTargetLocked ? LOCKED_INPUT_CLASS : ''
                        }`}
                      />
                    </LockedFieldControl>
                  )}
                </FormField>
                <AzureAccountDetectionStatus account={azureUri.account} />
              </div>
              {azureUri.isAzure && (
                <AzureStorageAccountField
                  idPrefix={idPrefix}
                  azureAccount={azureUri.account}
                  value={value}
                  onChange={(accountName) => onChange({ ...value, accountName })}
                  error={fieldErrors.accountName}
                  locked={isTargetLocked}
                />
              )}
              {!azureUri.isAzure && (
                <FormField
                  id={`${idPrefix}-database-filter`}
                  label="Database Filter (optional)"
                  className="sm:col-span-2"
                >
                  {(controlProps) => (
                    <TextInput
                      {...controlProps}
                      type="text"
                      value={value.databaseFilter}
                      onChange={(e) => onChange({ ...value, databaseFilter: e.target.value })}
                      placeholder="e.g. ClaimsDB"
                      className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                    />
                  )}
                </FormField>
              )}
              <ObjectStorageEndpointField
                idPrefix={idPrefix}
                value={value}
                azureUri={azureUri}
                onChange={(endpointUrl) =>
                  onChange({
                    ...value,
                    endpointUrl,
                    aliasConflicts: clearAliasConflict(value.aliasConflicts, 'endpointUrl'),
                  })
                }
                error={fieldErrors.endpointUrl}
                inputRef={endpointUrlInputRef}
                locked={isTargetLocked}
              />
              {azureUri.isAzure ? (
                <FormField
                  id={`${idPrefix}-database-filter`}
                  label="Database Filter (optional)"
                  className="sm:col-span-2"
                >
                  {(controlProps) => (
                    <TextInput
                      {...controlProps}
                      type="text"
                      value={value.databaseFilter}
                      onChange={(e) => onChange({ ...value, databaseFilter: e.target.value })}
                      placeholder="e.g. ClaimsDB"
                      className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                    />
                  )}
                </FormField>
              ) : (
                <ObjectStorageRegionField
                  idPrefix={idPrefix}
                  value={value.region}
                  onChange={(region) => onChange({ ...value, region })}
                  locked={isTargetLocked}
                />
              )}
            </div>
          );
        })()
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <FormField id={`${idPrefix}-host`} label="Host" error={fieldErrors.host}>
            {(controlProps) => (
              <LockedFieldControl locked={isTargetLocked}>
                <TextInput
                  {...controlProps}
                  type="text"
                  required
                  disabled={isTargetLocked}
                  value={value.host}
                  onChange={(e) => onChange({ ...value, host: e.target.value })}
                  placeholder="pg.synthetic.example"
                  className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                    isTargetLocked ? LOCKED_INPUT_CLASS : ''
                  }`}
                />
              </LockedFieldControl>
            )}
          </FormField>
          <FormField id={`${idPrefix}-port`} label="Port" error={fieldErrors.port}>
            {(controlProps) => (
              <LockedFieldControl locked={isTargetLocked}>
                <TextInput
                  {...controlProps}
                  type="text"
                  inputMode="numeric"
                  disabled={isTargetLocked}
                  value={value.port}
                  onChange={(e) => onChange({ ...value, port: e.target.value })}
                  placeholder="5432"
                  className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                    isTargetLocked ? LOCKED_INPUT_CLASS : ''
                  }`}
                />
              </LockedFieldControl>
            )}
          </FormField>
          <FormField id={`${idPrefix}-database`} label="Database" error={fieldErrors.database}>
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="text"
                required
                value={value.database}
                onChange={(e) => onChange({ ...value, database: e.target.value })}
                placeholder="claims"
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
          </FormField>
          <div data-guide-section="tls">
            <FormField id={`${idPrefix}-sslmode`} label="SSL Mode">
              {(controlProps) => (
                <LockedFieldControl locked={isTargetLocked}>
                  <Select
                    {...controlProps}
                    disabled={isTargetLocked}
                    value={value.sslMode}
                    onChange={(e) => onChange({ ...value, sslMode: e.target.value })}
                    className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                      isTargetLocked ? LOCKED_SELECT_CLASS : ''
                    }`}
                  >
                    {PG_SSL_MODES.map((sslModeOption) => (
                      <option key={sslModeOption} value={sslModeOption}>
                        {sslModeOption}
                      </option>
                    ))}
                  </Select>
                </LockedFieldControl>
              )}
            </FormField>
          </div>
          {isPgTlsEnabledSslMode(value.sslMode) ? (
            <PostgresTlsPanel
              idPrefix={idPrefix}
              sslMode={value.sslMode || PG_SSL_MODES[0]}
              caCertificate={value.caCertificate}
              tlsClientSecretId={value.tlsClientSecretId}
              caCertificateError={fieldErrors.caCertificate}
              tlsClientSecretIdError={fieldErrors.tlsClientSecretId}
              canReadKeys={tailKeyProps.canReadKeys}
              canManageKeys={tailKeyProps.canManageKeys}
              keys={tailKeyProps.keys}
              keysQueryStatus={tailKeyProps.keysQueryStatus}
              onChangeCaCertificate={(caCertificate) => onChange({ ...value, caCertificate })}
              onChangeTlsClientSecretId={(tlsClientSecretId) =>
                onChange({ ...value, tlsClientSecretId })
              }
              onCreateTlsSecret={onCreateTlsSecret}
            />
          ) : (
            (value.caCertificate.trim().length > 0 ||
              value.tlsClientSecretId.trim().length > 0) && (
              <div
                role="alert"
                className="sm:col-span-2 flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900"
              >
                <TriangleExclamationPoint
                  className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
                  aria-hidden="true"
                />
                <span>
                  TLS is disabled (<code className="font-mono">sslmode=disable</code>). Saving with{' '}
                  <code className="font-mono">disable</code> will omit the configured{' '}
                  {[
                    value.caCertificate.trim().length > 0 ? 'CA certificate' : null,
                    value.tlsClientSecretId.trim().length > 0
                      ? 'mTLS client certificate secret'
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' and ')}{' '}
                  from this connection. Switch back to another SSL mode to keep TLS credentials.
                </span>
              </div>
            )
          )}
          <div className="sm:col-span-2 rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-xs font-semibold text-slate-800">
                  Logical Replication (WAL CDC)
                </p>
                <p className="text-[11px] text-slate-500">
                  Optional <code className="font-mono">pgoutput</code> slot and publication for
                  change data capture. Verified live during Test Connection (
                  <code className="font-mono">wal_level = logical</code>,{' '}
                  <code className="font-mono">REPLICATION</code> privilege, publication).
                </p>
              </div>
              {value.replicationSlot.trim() && value.publicationName.trim() && (
                <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
                  WAL CDC configured
                </span>
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <FormField
                id={`${idPrefix}-replication-slot`}
                label="Replication slot"
                error={fieldErrors.replicationSlot}
                hint="Lowercase [a-z0-9_], max 63 chars."
              >
                {(controlProps) => (
                  <TextInput
                    {...controlProps}
                    type="text"
                    value={value.replicationSlot}
                    onChange={(e) => onChange({ ...value, replicationSlot: e.target.value })}
                    placeholder="unbak_orders_slot"
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
                  />
                )}
              </FormField>
              <FormField
                id={`${idPrefix}-publication-name`}
                label="Publication name"
                error={fieldErrors.publicationName}
                hint='Existing CREATE PUBLICATION name (case-sensitive; double-quote uppercase names in SQL, e.g. CREATE PUBLICATION "MyPub" ...).'
              >
                {(controlProps) => (
                  <TextInput
                    {...controlProps}
                    type="text"
                    value={value.publicationName}
                    onChange={(e) => onChange({ ...value, publicationName: e.target.value })}
                    placeholder="unbak_pub"
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
                  />
                )}
              </FormField>
              <FormField
                id={`${idPrefix}-initial-snapshot-mode`}
                label="Initial snapshot mode"
                error={fieldErrors.initialSnapshotMode}
              >
                {(controlProps) => (
                  <Select
                    {...controlProps}
                    value={value.initialSnapshotMode || 'initial'}
                    onChange={(e) => onChange({ ...value, initialSnapshotMode: e.target.value })}
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
                  >
                    <option value="initial">Initial (consistent COPY once)</option>
                    <option value="never">Never (WAL stream only)</option>
                    <option value="always">Always (re-snapshot every run)</option>
                  </Select>
                )}
              </FormField>
            </div>
          </div>
          <p className="sm:col-span-2 text-[11px] text-slate-500">
            Note: unbak-worker currently discovers local .bak files only. PostgreSQL sources can be
            registered and tested, but live PostgreSQL snapshot discovery is not yet enabled on
            workers.
          </p>
        </div>
      )}

      <ConnectorTailFields
        {...tailKeyProps}
        idPrefix={idPrefix}
        targetKind="connection"
        showSshTunnel={value.kind === 'postgres'}
        isBastionLocked={isBastionLocked}
        advancedJsonPlaceholder='{"connect_timeout_secs": 15}'
        value={value}
        onPatch={handleTailPatch}
        fieldErrors={fieldErrors}
        clearedSecretNotice={clearedSecretNotice}
      />
    </div>
  );
}

export function SinkStructuredFields({
  mode = 'add',
  baselineSecrets,
  idPrefix,
  value,
  onChange,
  fieldErrors = {},
  ...tailKeyProps
}: {
  mode?: 'add' | 'edit';
  baselineSecrets?: ConnectorSecretBaseline | null;
  idPrefix: string;
  value: SinkFormState;
  onChange: (next: SinkFormState) => void;
  fieldErrors?: SinkFieldErrors;
  canReadKeys: boolean;
  canManageKeys: boolean;
  keys: readonly SecretRef[];
  keysQueryStatus?: PickerQueryStatus;
  workers?: readonly WorkerStatus[];
  workersLoaded?: boolean;
  onCreateSecret?: () => void;
  onCreateSshTunnelSecret?: () => void;
}) {
  const clickhouseEndpointInputRef = useRef<HTMLInputElement>(null);
  const icebergCatalogUriInputRef = useRef<HTMLInputElement>(null);
  const icebergEndpointUrlInputRef = useRef<HTMLInputElement>(null);
  const { isTargetLocked, isBastionLocked } = computeConnectorSecretLocks({
    mode,
    canManageKeys: tailKeyProps.canManageKeys,
    baselineSecrets,
    secretId: value.secretId,
    sshTunnelSecretId: value.sshTunnelSecretId,
  });

  const { handleKindChange, handleTailPatch, clearedSecretNotice } = useConnectorKindChange({
    targetKind: 'sink',
    value,
    onChange,
    isTargetLocked,
    keys: tailKeyProps.keys,
    createEmptyForm: emptySinkForm,
    kindOptions: SINK_KINDS,
  });

  return (
    <div className="space-y-3">
      <SecretTargetLockNotice active={isTargetLocked} />
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <FormField id={`${idPrefix}-name`} label="Sink Name" error={fieldErrors.name}>
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="text"
              required
              value={value.name}
              onChange={(e) => onChange({ ...value, name: e.target.value })}
              placeholder="e.g. iceberg-sandbox"
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
            />
          )}
        </FormField>
        <FormField id={`${idPrefix}-kind`} label="Sink Engine">
          {(controlProps) => (
            <LockedFieldControl locked={isTargetLocked}>
              <Select
                {...controlProps}
                disabled={isTargetLocked}
                value={value.kind}
                onChange={(e) => handleKindChange(e.target.value)}
                className={`w-full rounded-md px-2.5 py-1.5 text-sm ${
                  isTargetLocked ? LOCKED_SELECT_CLASS : ''
                }`}
              >
                {SINK_KINDS.map((k) => (
                  <option key={k.value} value={k.value}>
                    {k.label}
                  </option>
                ))}
              </Select>
            </LockedFieldControl>
          )}
        </FormField>
      </div>

      {value.kind === 'clickhouse' ? (
        <div data-guide-section="prerequisites" className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <UrlAliasConflictNotice
              conflict={value.aliasConflicts?.endpoint}
              returnFocusRef={clickhouseEndpointInputRef}
              disabled={isTargetLocked}
              onSelectValue={(endpoint) =>
                onChange({
                  ...value,
                  endpoint,
                  aliasConflicts: clearAliasConflict(value.aliasConflicts, 'endpoint'),
                })
              }
            />
            <FormField
              id={`${idPrefix}-endpoint`}
              label="Endpoint URL"
              error={fieldErrors.endpoint}
            >
              {(controlProps) => (
                <LockedFieldControl locked={isTargetLocked}>
                  <TextInput
                    {...controlProps}
                    ref={clickhouseEndpointInputRef}
                    type="text"
                    required
                    disabled={isTargetLocked}
                    value={value.endpoint}
                    onChange={(e) =>
                      onChange({
                        ...value,
                        endpoint: e.target.value,
                        aliasConflicts: clearAliasConflict(value.aliasConflicts, 'endpoint'),
                      })
                    }
                    placeholder="http://clickhouse.synthetic.example:8123"
                    className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                      isTargetLocked ? LOCKED_INPUT_CLASS : ''
                    }`}
                  />
                </LockedFieldControl>
              )}
            </FormField>
          </div>
          <FormField id={`${idPrefix}-database`} label="Database" error={fieldErrors.database}>
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="text"
                required
                value={value.database}
                onChange={(e) => onChange({ ...value, database: e.target.value })}
                placeholder="clinical_sandbox"
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
          </FormField>
        </div>
      ) : (
        (() => {
          const azureUri = parseAzureUri(value.objectStoreUrl);
          const isS3 = S3_SCHEME_RE.test(value.objectStoreUrl.trim());
          return (
            <div data-guide-section="network" className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="sm:col-span-2">
                <FormField
                  id={`${idPrefix}-object-store-url`}
                  label="Object Store URL"
                  error={fieldErrors.objectStoreUrl}
                >
                  {(controlProps) => (
                    <LockedFieldControl locked={isTargetLocked}>
                      <TextInput
                        {...controlProps}
                        type="text"
                        required
                        disabled={isTargetLocked}
                        value={value.objectStoreUrl}
                        onChange={(e) => {
                          const nextUrl = e.target.value;
                          onChange({
                            ...value,
                            objectStoreUrl: nextUrl,
                            accountName: nextAccountNameForUriChange(
                              value.objectStoreUrl,
                              nextUrl,
                              value.accountName,
                            ),
                          });
                        }}
                        placeholder="s3://synthetic-warehouse/iceberg/"
                        className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                          isTargetLocked ? LOCKED_INPUT_CLASS : ''
                        }`}
                      />
                    </LockedFieldControl>
                  )}
                </FormField>
                <AzureAccountDetectionStatus account={azureUri.account} />
              </div>
              <FormField
                id={`${idPrefix}-namespace`}
                label="Namespace"
                error={fieldErrors.namespace}
              >
                {(controlProps) => (
                  <TextInput
                    {...controlProps}
                    type="text"
                    required
                    value={value.namespace}
                    onChange={(e) => onChange({ ...value, namespace: e.target.value })}
                    placeholder="claims_lake"
                    className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                  />
                )}
              </FormField>
              <div>
                <UrlAliasConflictNotice
                  conflict={value.aliasConflicts?.catalogUri}
                  returnFocusRef={icebergCatalogUriInputRef}
                  disabled={isTargetLocked}
                  onSelectValue={(catalogUri) =>
                    onChange({
                      ...value,
                      catalogUri,
                      aliasConflicts: clearAliasConflict(value.aliasConflicts, 'catalogUri'),
                    })
                  }
                />
                <FormField
                  id={`${idPrefix}-catalog-uri`}
                  label="Catalog URI (optional)"
                  error={fieldErrors.catalogUri}
                >
                  {(controlProps) => (
                    <LockedFieldControl locked={isTargetLocked}>
                      <TextInput
                        {...controlProps}
                        ref={icebergCatalogUriInputRef}
                        type="text"
                        disabled={isTargetLocked}
                        value={value.catalogUri}
                        onChange={(e) =>
                          onChange({
                            ...value,
                            catalogUri: e.target.value,
                            aliasConflicts: clearAliasConflict(value.aliasConflicts, 'catalogUri'),
                          })
                        }
                        placeholder="https://catalog.synthetic.example"
                        className={`w-full rounded-md px-2.5 py-1.5 text-sm font-mono ${
                          isTargetLocked ? LOCKED_INPUT_CLASS : ''
                        }`}
                      />
                    </LockedFieldControl>
                  )}
                </FormField>
              </div>
              {azureUri.isAzure && (
                <AzureStorageAccountField
                  idPrefix={idPrefix}
                  azureAccount={azureUri.account}
                  value={value}
                  onChange={(accountName) => onChange({ ...value, accountName })}
                  error={fieldErrors.accountName}
                  locked={isTargetLocked}
                />
              )}
              <ObjectStorageEndpointField
                idPrefix={idPrefix}
                value={value}
                azureUri={azureUri}
                onChange={(endpointUrl) =>
                  onChange({
                    ...value,
                    endpointUrl,
                    aliasConflicts: clearAliasConflict(value.aliasConflicts, 'endpointUrl'),
                  })
                }
                error={fieldErrors.endpointUrl}
                inputRef={icebergEndpointUrlInputRef}
                locked={isTargetLocked}
                className={azureUri.isAzure || isS3 ? undefined : 'sm:col-span-2'}
              />
              {isS3 && (
                <ObjectStorageRegionField
                  idPrefix={idPrefix}
                  value={value.region}
                  onChange={(region) => onChange({ ...value, region })}
                  locked={isTargetLocked}
                />
              )}
            </div>
          );
        })()
      )}

      <ConnectorTailFields
        {...tailKeyProps}
        idPrefix={idPrefix}
        targetKind="sink"
        showSshTunnel={value.kind === 'clickhouse'}
        isBastionLocked={isBastionLocked}
        advancedJsonPlaceholder='{"retries": 3}'
        value={value}
        onPatch={handleTailPatch}
        fieldErrors={fieldErrors}
        clearedSecretNotice={clearedSecretNotice}
      />
    </div>
  );
}
