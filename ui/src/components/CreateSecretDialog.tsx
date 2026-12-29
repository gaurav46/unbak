import { useRef, useState, type RefObject, type SubmitEvent } from 'react';
import { CircleCheck, Cloud, KeyRound, Lock, TriangleExclamationPoint, X } from 'lucide-react';
import { errorMessage } from '../api/client';
import { useCreateKey, useKeyMetadata, useValidateExternalSecretRef } from '../api/hooks';
import type {
  PqcEncryptedEnvelope,
  SecretRef,
  SecretStorageBackend,
  ValidateExternalSecretRefResponse,
} from '../api/types';
import { hasPemCertificateBlock } from '../lib/pemValidation';
import { acquirePqcChallengeContext } from '../lib/pqcChallenge';
import { sealSecretForUpload } from '../lib/secretEnvelope';
import {
  CREATABLE_SECRET_PURPOSES,
  EXTERNAL_SECRET_BACKENDS,
  getSecretBackendMetadata,
  type SecretPurposeValue,
} from '../lib/secretMetadata';
import {
  ActionButton,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  Select,
  TextArea,
  TextInput,
  focusFieldById,
  Heading,
} from './FormControls';
import { KekMetadataStatus } from './KekMetadataStatus';
import { ModalDialog } from './ModalDialog';
import {
  ConnectionCredentialFields,
  connectionCredentialFieldId,
  createEmptyConnectionCredential,
  validateAndSerializeConnectionCredential,
  type ConnectionCredentialErrorField,
  type ConnectionCredentialFormat,
  type ConnectionCredentialValue,
} from './ConnectionCredentialFields';
import {
  SshCredentialFields,
  createEmptySshCredential,
  validateAndSerializeSshCredential,
  type SshCredentialMode,
  type SshCredentialValue,
} from './SshCredentialFields';
import {
  TlsClientCertFields,
  createEmptyTlsClientCert,
  validateAndSerializeTlsClientCert,
  type TlsClientCertValue,
} from './TlsClientCertFields';

export interface CreateSecretDialogProps {
  open: boolean;
  defaultPurpose?: SecretPurposeValue;
  defaultSshCredentialMode?: SshCredentialMode;
  defaultConnectionCredentialFormat?: ConnectionCredentialFormat;
  connectorKind?: string;
  allowedPurposes?: readonly SecretPurposeValue[];
  title?: string;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onCreated: (secret: SecretRef) => void;
}

/**
 * Reusable modal dialog for creating server-generated 256-bit keys or envelope-encrypted secrets
 * via `POST /api/keys` (ADR 0008). Secret plaintext is sealed in the browser and cleared on
 * successful creation or when the dialog closes; it is never logged, returned, or displayed.
 */
export function CreateSecretDialog({
  open,
  defaultPurpose = 'connection_credential',
  defaultSshCredentialMode = 'ssh_key',
  defaultConnectionCredentialFormat = 'raw',
  connectorKind,
  allowedPurposes,
  title = 'New Envelope-Encrypted Secret',
  returnFocusRef,
  onClose,
  onCreated,
}: CreateSecretDialogProps) {
  const availablePurposes =
    allowedPurposes && allowedPurposes.length > 0
      ? CREATABLE_SECRET_PURPOSES.filter((p) => allowedPurposes.includes(p.value))
      : CREATABLE_SECRET_PURPOSES;
  const effectiveDefaultPurpose = availablePurposes.some((p) => p.value === defaultPurpose)
    ? defaultPurpose
    : (availablePurposes[0]?.value ?? defaultPurpose);

  const createKey = useCreateKey();
  const validateExternalRef = useValidateExternalSecretRef();
  const keyMetadata = useKeyMetadata(open);
  const activeKekId = keyMetadata.data?.active_kek_id ?? '';
  const externalBackends = keyMetadata.data?.external_backends ?? [];
  const configuredExternalBackends = externalBackends.filter((b) => b.configured);
  const [name, setName] = useState('');
  const [purpose, setPurpose] = useState<string>(effectiveDefaultPurpose);
  const [storageMode, setStorageMode] = useState<'internal' | 'external'>('internal');
  const [externalBackend, setExternalBackend] =
    useState<SecretStorageBackend>('aws_secrets_manager');
  const [externalRef, setExternalRef] = useState('');
  const [validationResult, setValidationResult] =
    useState<ValidateExternalSecretRefResponse | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [prevSyncKey, setPrevSyncKey] = useState<string>(
    `${open}:${effectiveDefaultPurpose}:${defaultSshCredentialMode}:${defaultConnectionCredentialFormat}`,
  );
  const [kekId, setKekId] = useState('');
  const [kekIdTouched, setKekIdTouched] = useState(false);
  const [secretValue, setSecretValue] = useState('');
  const [connectionCredential, setConnectionCredential] = useState<ConnectionCredentialValue>(() =>
    createEmptyConnectionCredential(defaultConnectionCredentialFormat),
  );
  const [sshCredential, setSshCredential] = useState<SshCredentialValue>(() =>
    createEmptySshCredential(defaultSshCredentialMode),
  );
  const [tlsClientCert, setTlsClientCert] = useState<TlsClientCertValue>(() =>
    createEmptyTlsClientCert(),
  );
  const [sealing, setSealing] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<{
    name?: string;
    externalRef?: string;
    secretValue?: string;
    connectionCredentialField?: ConnectionCredentialErrorField;
    tlsCert?: string;
    tlsKey?: string;
  }>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  const syncKey = `${open}:${effectiveDefaultPurpose}:${defaultSshCredentialMode}:${defaultConnectionCredentialFormat}`;
  if (syncKey !== prevSyncKey) {
    setPrevSyncKey(syncKey);
    if (open) {
      setName('');
      setPurpose(effectiveDefaultPurpose);
      setStorageMode('internal');
      setExternalBackend('aws_secrets_manager');
      setExternalRef('');
      setValidationResult(null);
      setValidationError(null);
      setKekId('');
      setKekIdTouched(false);
      setSecretValue('');
      setConnectionCredential(createEmptyConnectionCredential(defaultConnectionCredentialFormat));
      setSshCredential(createEmptySshCredential(defaultSshCredentialMode));
      setTlsClientCert(createEmptyTlsClientCert());
      setFieldErrors({});
      setServerError(null);
    } else {
      setName('');
      setExternalRef('');
      setValidationResult(null);
      setValidationError(null);
      setSecretValue('');
      setConnectionCredential(createEmptyConnectionCredential(defaultConnectionCredentialFormat));
      setSshCredential(createEmptySshCredential(defaultSshCredentialMode));
      setTlsClientCert(createEmptyTlsClientCert());
    }
  }

  const displayedKekId = kekIdTouched ? kekId : activeKekId;
  const isSubmitting = createKey.isPending || sealing;
  const selectedMeta = availablePurposes.find((p) => p.value === purpose);
  const isServerGenerated = selectedMeta?.serverGenerated ?? false;
  const isExternalMode = !isServerGenerated && storageMode === 'external';
  const externalBackendMeta = getSecretBackendMetadata(externalBackend);
  const isConnectionCredential = purpose === 'connection_credential';
  const isBackupCert = purpose === 'backup_cert';
  const isTlsClientCert = purpose === 'tls_client_cert';
  const isSshTunnelCredential = purpose === 'ssh_tunnel_credential';

  const handleClose = () => {
    setName('');
    setExternalRef('');
    setValidationResult(null);
    setValidationError(null);
    setSecretValue('');
    setConnectionCredential(createEmptyConnectionCredential(defaultConnectionCredentialFormat));
    setSshCredential(createEmptySshCredential(defaultSshCredentialMode));
    setTlsClientCert(createEmptyTlsClientCert());
    onClose();
  };

  const handleTestExternalRef = async () => {
    const trimmedRef = externalRef.trim();
    if (!trimmedRef) {
      setFieldErrors((prev) => ({
        ...prev,
        externalRef: 'Enter an external secret reference to test.',
      }));
      focusFieldById('secret-external-ref');
      return;
    }
    setFieldErrors((prev) => ({ ...prev, externalRef: undefined }));
    setValidationError(null);
    setValidationResult(null);
    try {
      const res = await validateExternalRef.mutateAsync({
        storage_backend: externalBackend,
        external_ref: trimmedRef,
      });
      setValidationResult(res);
    } catch (err) {
      setValidationError(errorMessage(err));
    }
  };

  const handleSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting || submittingRef.current) return;
    const trimmedName = name.trim();
    const trimmedKek = displayedKekId.trim();
    const trimmedExternalRef = externalRef.trim();
    const nextFieldErrors: {
      name?: string;
      externalRef?: string;
      secretValue?: string;
      connectionCredentialField?: ConnectionCredentialErrorField;
      tlsCert?: string;
      tlsKey?: string;
    } = {};
    let focusTargetId = isExternalMode ? 'secret-external-ref' : 'secret-value';
    let secretPayload: string | null = null;

    if (!trimmedName) {
      nextFieldErrors.name = 'Secret name is required.';
    }
    if (isExternalMode) {
      if (!trimmedExternalRef) {
        nextFieldErrors.externalRef =
          'Enter the external secret ARN, resource path, or Vault KV path.';
      }
    } else if (!isServerGenerated) {
      if (isConnectionCredential) {
        const connValidation = validateAndSerializeConnectionCredential(connectionCredential, {
          required: true,
        });
        if (connValidation.error) {
          nextFieldErrors.secretValue = connValidation.error;
          nextFieldErrors.connectionCredentialField = connValidation.errorField;
          focusTargetId = connValidation.errorField
            ? connectionCredentialFieldId('create-connection-credential', connValidation.errorField)
            : 'create-connection-credential-raw-value';
        } else {
          secretPayload = connValidation.payload;
        }
      } else if (isSshTunnelCredential) {
        const sshValidation = validateAndSerializeSshCredential(sshCredential, { required: true });
        if (sshValidation.error) {
          nextFieldErrors.secretValue = sshValidation.error;
          focusTargetId =
            sshValidation.errorField === 'password'
              ? 'create-ssh-credential-password'
              : 'create-ssh-credential-private-key';
        } else {
          secretPayload = sshValidation.payload;
        }
      } else if (isTlsClientCert) {
        const tlsValidation = validateAndSerializeTlsClientCert(tlsClientCert, { required: true });
        if (tlsValidation.error) {
          if (tlsValidation.errorField === 'clientKey') {
            nextFieldErrors.tlsKey = tlsValidation.error;
            focusTargetId = 'create-tls-client-cert-private-key';
          } else {
            nextFieldErrors.tlsCert = tlsValidation.error;
            focusTargetId = 'create-tls-client-cert-certificate';
          }
        } else {
          secretPayload = tlsValidation.payload;
        }
      } else if (!secretValue.trim()) {
        nextFieldErrors.secretValue =
          'Enter the credential or certificate secret to envelope-encrypt.';
      } else if (isBackupCert && !hasPemCertificateBlock(secretValue)) {
        nextFieldErrors.secretValue =
          'Enter a valid multi-line PEM certificate including -----BEGIN CERTIFICATE----- and -----END CERTIFICATE----- lines.';
      } else {
        secretPayload = secretValue;
      }
    }
    if (
      nextFieldErrors.name ||
      nextFieldErrors.externalRef ||
      nextFieldErrors.secretValue ||
      nextFieldErrors.tlsCert ||
      nextFieldErrors.tlsKey
    ) {
      setFieldErrors(nextFieldErrors);
      setServerError(null);
      focusFieldById(nextFieldErrors.name ? 'secret-name' : focusTargetId);
      return;
    }

    setFieldErrors({});
    setServerError(null);
    submittingRef.current = true;
    try {
      let pqcEncryptedSecret: PqcEncryptedEnvelope | null = null;
      if (!isExternalMode && !isServerGenerated && secretPayload !== null) {
        setSealing(true);
        const { kemKey, challenges } = await acquirePqcChallengeContext();
        pqcEncryptedSecret = await sealSecretForUpload(
          kemKey,
          trimmedName,
          purpose,
          challenges[0]!.challenge,
          secretPayload,
        );
      }

      const created = await createKey.mutateAsync({
        name: trimmedName,
        purpose,
        storage_backend: isExternalMode ? externalBackend : 'internal_envelope',
        external_ref: isExternalMode ? trimmedExternalRef : null,
        kek_id: isExternalMode ? null : trimmedKek || null,
        ciphertext_hex: null,
        wrapped_dek_hex: null,
        pqc_encrypted_secret: pqcEncryptedSecret,
      });
      setName('');
      setExternalRef('');
      setValidationResult(null);
      setValidationError(null);
      setSecretValue('');
      setConnectionCredential(createEmptyConnectionCredential(defaultConnectionCredentialFormat));
      setSshCredential(createEmptySshCredential(defaultSshCredentialMode));
      setTlsClientCert(createEmptyTlsClientCert());
      setFieldErrors({});
      setServerError(null);
      onCreated(created);
    } catch (err) {
      setServerError(errorMessage(err));
    } finally {
      submittingRef.current = false;
      setSealing(false);
    }
  };

  return (
    <ModalDialog
      open={open}
      onClose={handleClose}
      labelledBy="create-secret-dialog-title"
      initialFocusRef={nameInputRef}
      returnFocusRef={returnFocusRef}
      preventClose={isSubmitting}
      header={
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-indigo-600" aria-hidden="true" />
            <Heading level="dialog" id="create-secret-dialog-title">
              {title}
            </Heading>
          </div>
          <button
            type="button"
            aria-label="Close dialog"
            disabled={isSubmitting}
            onClick={handleClose}
            className="rounded-lg p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      }
      formProps={{
        noValidate: true,
        onSubmit: (e) => void handleSubmit(e),
        'aria-label': 'Create envelope-encrypted key or secret',
      }}
      bodyClassName="space-y-3.5 px-5 py-4"
      footer={
        <div className="flex justify-end gap-2 border-t border-slate-200 px-5 py-3.5">
          <OutlinedButton
            disabled={isSubmitting}
            onClick={handleClose}
            className="hover:bg-slate-100"
          >
            Cancel
          </OutlinedButton>
          <ActionButton
            type="submit"
            tone="primary"
            pending={isSubmitting}
            pendingLabel={isExternalMode ? 'Saving…' : 'Encrypting…'}
          >
            {isServerGenerated
              ? 'Generate Key'
              : isExternalMode
                ? 'Save Secret Reference'
                : 'Save Secret'}
          </ActionButton>
        </div>
      }
    >
      <FormField id="secret-name" label="Secret Name" error={fieldErrors.name}>
        {(controlProps) => (
          <TextInput
            ref={nameInputRef}
            {...controlProps}
            type="text"
            required
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              if (fieldErrors.name) {
                setFieldErrors((prev) => ({ ...prev, name: undefined }));
              }
            }}
            placeholder={
              isServerGenerated
                ? 'e.g. clinical-token-key'
                : purpose === 'webhook_signing'
                  ? 'e.g. pagerduty-hmac-secret'
                  : purpose === 'smtp_credential'
                    ? 'e.g. workspace-smtp-relay-pass'
                    : purpose === 'ssh_tunnel_credential'
                      ? 'e.g. prod-bastion-ssh-key'
                      : purpose === 'tls_client_cert'
                        ? 'e.g. pg-claims-mtls-client'
                        : 'e.g. s3-clinical-backups-cred'
            }
            className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
          />
        )}
      </FormField>

      <div>
        <label htmlFor="secret-purpose" className="block text-xs font-medium text-slate-700">
          Purpose
        </label>
        <Select
          id="secret-purpose"
          value={purpose}
          onChange={(e) => {
            const nextPurpose = e.target.value;
            setPurpose(nextPurpose);
            const nextMeta = availablePurposes.find((p) => p.value === nextPurpose);
            if (nextMeta?.serverGenerated) {
              setStorageMode('internal');
            }
            setSecretValue('');
            setValidationResult(null);
            setValidationError(null);
            setConnectionCredential(
              createEmptyConnectionCredential(defaultConnectionCredentialFormat),
            );
            setSshCredential(createEmptySshCredential(defaultSshCredentialMode));
            setTlsClientCert(createEmptyTlsClientCert());
            setFieldErrors({});
            setServerError(null);
          }}
          className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
        >
          {availablePurposes.map((p) => (
            <option key={p.value} value={p.value}>
              {p.createLabel}
            </option>
          ))}
        </Select>
      </div>

      {!isServerGenerated && (
        <div>
          <span className="block text-xs font-medium text-slate-700">Storage Backend</span>
          <div
            role="group"
            aria-label="Storage backend mode"
            className="mt-1 grid grid-cols-2 gap-1 rounded-lg border border-slate-200 bg-slate-100 p-1"
          >
            <button
              type="button"
              aria-pressed={storageMode === 'external'}
              disabled={isSubmitting}
              onClick={() => {
                setStorageMode('external');
                setFieldErrors((prev) => ({
                  ...prev,
                  secretValue: undefined,
                  connectionCredentialField: undefined,
                  tlsCert: undefined,
                  tlsKey: undefined,
                }));
                setServerError(null);
              }}
              className={`inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors focus:outline-hidden focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-indigo-700 ${
                storageMode === 'external'
                  ? 'bg-white text-indigo-700 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Cloud className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              External Secret Store
            </button>
            <button
              type="button"
              aria-pressed={storageMode === 'internal'}
              disabled={isSubmitting}
              onClick={() => {
                setStorageMode('internal');
                setFieldErrors((prev) => ({ ...prev, externalRef: undefined }));
                setValidationResult(null);
                setValidationError(null);
                setServerError(null);
              }}
              className={`inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors focus:outline-hidden focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-indigo-700 ${
                storageMode === 'internal'
                  ? 'bg-white text-indigo-700 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              Internal Envelope
            </button>
          </div>
        </div>
      )}

      {isExternalMode ? (
        <div className="space-y-3">
          <div>
            <label
              htmlFor="secret-external-provider"
              className="block text-xs font-medium text-slate-700"
            >
              Secret Manager Provider
            </label>
            <Select
              id="secret-external-provider"
              value={externalBackend}
              disabled={isSubmitting}
              onChange={(e) => {
                setExternalBackend(e.target.value as SecretStorageBackend);
                setValidationResult(null);
                setValidationError(null);
                setFieldErrors((prev) => ({ ...prev, externalRef: undefined }));
              }}
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
            >
              {EXTERNAL_SECRET_BACKENDS.map((b) => (
                <option key={b.value} value={b.value}>
                  {b.label}
                </option>
              ))}
            </Select>
            <p className="mt-1 text-[11px] text-slate-500">
              {configuredExternalBackends.length > 0 ? (
                <>
                  Configured backends:{' '}
                  <span className="font-medium text-slate-700">
                    {configuredExternalBackends.map((b) => b.label).join(', ')}
                  </span>
                </>
              ) : (
                'No external secret store backends are currently configured on this server.'
              )}
            </p>
          </div>

          <FormField
            id="secret-external-ref"
            label="External Secret Reference"
            hint={externalBackendMeta.refHelper}
            error={fieldErrors.externalRef}
          >
            {(controlProps) => (
              <div className="mt-1 flex items-center gap-2">
                <TextInput
                  {...controlProps}
                  type="text"
                  required
                  spellCheck={false}
                  disabled={isSubmitting}
                  value={externalRef}
                  onChange={(e) => {
                    setExternalRef(e.target.value);
                    setValidationResult(null);
                    setValidationError(null);
                    if (fieldErrors.externalRef) {
                      setFieldErrors((prev) => ({ ...prev, externalRef: undefined }));
                    }
                  }}
                  placeholder={externalBackendMeta.refPlaceholder}
                  className="w-full rounded-md px-2.5 py-1.5 text-xs font-mono"
                />
                <OutlinedButton
                  type="button"
                  size="sm"
                  disabled={isSubmitting || validateExternalRef.isPending}
                  onClick={() => void handleTestExternalRef()}
                  className="shrink-0 whitespace-nowrap"
                >
                  {validateExternalRef.isPending ? 'Testing…' : 'Test Reference'}
                </OutlinedButton>
              </div>
            )}
          </FormField>

          {validationResult && (
            <div
              role="status"
              data-testid="external-ref-validation-banner"
              className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-xs ${
                validationResult.valid
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                  : 'border-amber-200 bg-amber-50 text-amber-900'
              }`}
            >
              {validationResult.valid ? (
                <CircleCheck
                  className="h-4 w-4 shrink-0 text-emerald-600 mt-0.5"
                  aria-hidden="true"
                />
              ) : (
                <TriangleExclamationPoint
                  className="h-4 w-4 shrink-0 text-amber-600 mt-0.5"
                  aria-hidden="true"
                />
              )}
              <div className="space-y-0.5 min-w-0">
                <p className="font-medium">{validationResult.message}</p>
                {validationResult.hint && (
                  <p className="text-[11px] opacity-90">{validationResult.hint}</p>
                )}
              </div>
            </div>
          )}

          {validationError && <FormErrorSummary error={validationError} />}
        </div>
      ) : (
        <div>
          <label htmlFor="secret-kek-id" className="block text-xs font-medium text-slate-700">
            KEK ID
          </label>
          <TextInput
            id="secret-kek-id"
            type="text"
            value={displayedKekId}
            onChange={(e) => {
              setKekIdTouched(true);
              setKekId(e.target.value);
            }}
            placeholder={activeKekId || 'Server active KEK'}
            className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
          />
          <KekMetadataStatus
            variant="create"
            activeKekId={activeKekId}
            isLoading={keyMetadata.isLoading}
            isError={keyMetadata.isError}
            isFetching={keyMetadata.isFetching}
            error={keyMetadata.error}
            onRetry={() => void keyMetadata.refetch()}
          />
        </div>
      )}

      {isExternalMode ? null : isServerGenerated ? (
        <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
          A 256-bit key is generated on the server using the OS CSPRNG and stored wrapped under{' '}
          <span className="font-mono">
            {displayedKekId || activeKekId || 'the server active KEK'}
          </span>{' '}
          (AES-256-GCM). Plaintext is never returned.
        </p>
      ) : isConnectionCredential ? (
        <ConnectionCredentialFields
          idPrefix="create-connection-credential"
          variant="create"
          value={connectionCredential}
          connectorKind={connectorKind}
          onChange={(next) => {
            setConnectionCredential(next);
            if (fieldErrors.secretValue || fieldErrors.connectionCredentialField) {
              setFieldErrors((prev) => ({
                ...prev,
                secretValue: undefined,
                connectionCredentialField: undefined,
              }));
            }
          }}
          error={fieldErrors.secretValue}
          errorField={fieldErrors.connectionCredentialField}
          disabled={isSubmitting}
        />
      ) : isSshTunnelCredential ? (
        <SshCredentialFields
          idPrefix="create-ssh-credential"
          variant="create"
          value={sshCredential}
          onChange={(next) => {
            setSshCredential(next);
            if (fieldErrors.secretValue) {
              setFieldErrors((prev) => ({ ...prev, secretValue: undefined }));
            }
          }}
          error={fieldErrors.secretValue}
          disabled={isSubmitting}
        />
      ) : isTlsClientCert ? (
        <TlsClientCertFields
          idPrefix="create-tls-client-cert"
          variant="create"
          value={tlsClientCert}
          onChange={(next) => {
            setTlsClientCert(next);
            if (fieldErrors.tlsCert || fieldErrors.tlsKey) {
              setFieldErrors((prev) => ({
                ...prev,
                tlsCert: undefined,
                tlsKey: undefined,
              }));
            }
          }}
          certificateError={fieldErrors.tlsCert}
          privateKeyError={fieldErrors.tlsKey}
          disabled={isSubmitting}
        />
      ) : (
        <FormField
          id="secret-value"
          label="Secret Value (write-only)"
          hint={
            <span className="flex items-center gap-1">
              <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
              Encrypted in your browser before storage; plaintext is never shown again.
            </span>
          }
          error={fieldErrors.secretValue}
        >
          {(controlProps) =>
            isBackupCert ? (
              <TextArea
                {...controlProps}
                rows={5}
                required
                spellCheck={false}
                value={secretValue}
                onChange={(e) => {
                  setSecretValue(e.target.value);
                  if (fieldErrors.secretValue) {
                    setFieldErrors((prev) => ({ ...prev, secretValue: undefined }));
                  }
                }}
                placeholder={'-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----'}
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs font-mono"
              />
            ) : (
              <TextInput
                {...controlProps}
                type="password"
                autoComplete="new-password"
                required
                value={secretValue}
                onChange={(e) => {
                  setSecretValue(e.target.value);
                  if (fieldErrors.secretValue) {
                    setFieldErrors((prev) => ({ ...prev, secretValue: undefined }));
                  }
                }}
                placeholder={
                  purpose === 'webhook_signing'
                    ? 'Shared HMAC-SHA256 signing secret'
                    : purpose === 'smtp_credential'
                      ? 'SMTP relay authentication password or app token'
                      : 'Password, access key, or certificate secret'
                }
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )
          }
        </FormField>
      )}

      <FormErrorSummary error={serverError} />
    </ModalDialog>
  );
}
