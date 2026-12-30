import { useRef, useState, type SubmitEvent } from 'react';
import { Info, Lock, TriangleExclamationPoint, X } from 'lucide-react';
import { apiCall, errorMessage } from '../api/client';
import { useUpdateKey } from '../api/hooks';
import type { PqcEncryptedEnvelope, SecretRef } from '../api/types';
import { hasPemCertificateBlock } from '../lib/pemValidation';
import { sealSecretForUpdate } from '../lib/secretEnvelope';
import {
  formatSecretBackendLabel,
  formatSecretPurposeLabel,
  getSecretBackendMetadata,
  getSecretEditImpactCopy,
  isExternalStorageBackend,
  isServerGeneratedPurpose,
} from '../lib/secretMetadata';
import { ExternalSecretRefField } from './ExternalSecretRefField';
import {
  ActionButton,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  TextArea,
  TextInput,
  focusFieldById,
} from './FormControls';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ModalDialog } from './ModalDialog';
import {
  ConnectionCredentialFields,
  connectionCredentialFieldId,
  createEmptyConnectionCredential,
  validateAndSerializeConnectionCredential,
  type ConnectionCredentialErrorField,
  type ConnectionCredentialValue,
} from './ConnectionCredentialFields';
import {
  SshCredentialFields,
  createEmptySshCredential,
  validateAndSerializeSshCredential,
  type SshCredentialValue,
} from './SshCredentialFields';
import {
  TlsClientCertFields,
  createEmptyTlsClientCert,
  validateAndSerializeTlsClientCert,
  type TlsClientCertValue,
} from './TlsClientCertFields';

export interface EditSecretDialogProps {
  open?: boolean;
  secret: SecretRef | null;
  fallbackName?: string;
  onClose: () => void;
  onUpdated: (secret: SecretRef, valueUpdated: boolean) => void;
}

/**
 * Modal dialog for in-place secret updates (`PATCH /api/keys/{id}`, ADR 0008 + ADR 0012).
 *
 * Replacement credential plaintext is sealed in the browser with ML-KEM-768 using a single-use
 * challenge and AAD `keys.update:<secret_id>:<purpose>:<challenge>`. The write-only password
 * input is cleared on submit and on close so plaintext never lingers in UI state.
 */
export function EditSecretDialog({
  open,
  secret,
  fallbackName,
  onClose,
  onUpdated,
}: EditSecretDialogProps) {
  const isOpen = open ?? secret !== null;
  const isRemoved = isOpen && secret === null;
  const updateKey = useUpdateKey();
  const [name, setName] = useState('');
  const [externalRef, setExternalRef] = useState('');
  const [secretValue, setSecretValue] = useState('');
  const [connectionCredential, setConnectionCredential] = useState<ConnectionCredentialValue>(() =>
    createEmptyConnectionCredential('raw'),
  );
  const [sshCredential, setSshCredential] = useState<SshCredentialValue>(() =>
    createEmptySshCredential('ssh_key'),
  );
  const [tlsClientCert, setTlsClientCert] = useState<TlsClientCertValue>(() =>
    createEmptyTlsClientCert(),
  );
  const [reason, setReason] = useState('');
  const [sealing, setSealing] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<{
    name?: string;
    externalRef?: string;
    secretValue?: string;
    connectionCredentialField?: ConnectionCredentialErrorField;
    tlsCert?: string;
    tlsKey?: string;
    reason?: string;
  }>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const [prevSessionId, setPrevSessionId] = useState<string | null>(null);
  const [openedBaseline, setOpenedBaseline] = useState<{
    id: string;
    name: string;
    version: number;
  } | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  const sessionId = isOpen && secret ? secret.id : null;
  if (sessionId !== prevSessionId) {
    setPrevSessionId(sessionId);
    if (secret && isOpen) {
      setName(secret.name);
      setExternalRef(secret.external_ref ?? '');
      setOpenedBaseline({ id: secret.id, name: secret.name, version: secret.version });
      setSecretValue('');
      setConnectionCredential(createEmptyConnectionCredential('raw'));
      setSshCredential(createEmptySshCredential('ssh_key'));
      setTlsClientCert(createEmptyTlsClientCert());
      setReason('');
      setFieldErrors({});
      setServerError(null);
    } else {
      setExternalRef('');
      setOpenedBaseline(null);
      setSecretValue('');
      setConnectionCredential(createEmptyConnectionCredential('raw'));
      setSshCredential(createEmptySshCredential('ssh_key'));
      setTlsClientCert(createEmptyTlsClientCert());
      setReason('');
      setFieldErrors({});
      setServerError(null);
    }
  }

  const versionChangedOnServer = Boolean(
    secret &&
    openedBaseline &&
    openedBaseline.id === secret.id &&
    secret.version !== openedBaseline.version,
  );
  const nameChangedOnServer = Boolean(
    secret &&
    openedBaseline &&
    openedBaseline.id === secret.id &&
    secret.name !== openedBaseline.name,
  );
  const serverChangedSummary =
    secret && (versionChangedOnServer || nameChangedOnServer)
      ? [
          versionChangedOnServer ? `version is now v${secret.version}` : null,
          nameChangedOnServer ? `name is now "${secret.name}"` : null,
        ]
          .filter(Boolean)
          .join(' and ')
      : null;

  const isSubmitting = updateKey.isPending || sealing;
  const purposeLabel = secret ? formatSecretPurposeLabel(secret.purpose) : '';
  const isExternalBackend = secret ? isExternalStorageBackend(secret.storage_backend) : false;
  const isServerGenerated = secret ? isServerGeneratedPurpose(secret.purpose) : false;
  const nameChanged = Boolean(secret && name.trim() !== secret.name);
  const externalRefChanged = Boolean(
    secret && isExternalBackend && externalRef.trim() !== (secret.external_ref ?? ''),
  );
  const submitLabel =
    !secret || isServerGenerated
      ? 'Save Changes'
      : isExternalBackend
        ? nameChanged && !externalRefChanged
          ? 'Save Changes'
          : 'Save Reference'
        : 'Save & Encrypt';
  const isConnectionCredential = secret?.purpose === 'connection_credential';
  const isBackupCert = secret?.purpose === 'backup_cert';
  const isTlsClientCert = secret?.purpose === 'tls_client_cert';
  const isSshTunnelCredential = secret?.purpose === 'ssh_tunnel_credential';
  const editImpact = secret ? getSecretEditImpactCopy(secret.purpose, secret.used_by ?? []) : null;

  const handleClose = () => {
    setSecretValue('');
    setConnectionCredential(createEmptyConnectionCredential('raw'));
    setSshCredential(createEmptySshCredential('ssh_key'));
    setTlsClientCert(createEmptyTlsClientCert());
    setReason('');
    setFieldErrors({});
    setServerError(null);
    onClose();
  };

  const handleSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!secret || isSubmitting || submittingRef.current) return;

    const trimmedName = name.trim();
    const trimmedExternalRef = externalRef.trim();
    const trimmedReason = reason.trim();
    const nameChanged = trimmedName !== secret.name;
    const externalRefChanged =
      isExternalBackend && trimmedExternalRef !== (secret.external_ref ?? '');
    const nextFieldErrors: {
      name?: string;
      externalRef?: string;
      secretValue?: string;
      connectionCredentialField?: ConnectionCredentialErrorField;
      tlsCert?: string;
      tlsKey?: string;
      reason?: string;
    } = {};
    let secretFocusTargetId = 'edit-secret-value';

    if (!trimmedName) {
      nextFieldErrors.name = 'Secret name is required.';
    }

    let secretPayload: string | null = null;
    if (isExternalBackend) {
      if (!trimmedExternalRef) {
        nextFieldErrors.externalRef = 'External secret reference is required.';
      }
    } else if (isConnectionCredential) {
      const connValidation = validateAndSerializeConnectionCredential(connectionCredential, {
        required: false,
      });
      if (connValidation.error) {
        nextFieldErrors.secretValue = connValidation.error;
        nextFieldErrors.connectionCredentialField = connValidation.errorField;
        secretFocusTargetId = connValidation.errorField
          ? connectionCredentialFieldId('edit-connection-credential', connValidation.errorField)
          : 'edit-connection-credential-raw-value';
      } else {
        secretPayload = connValidation.payload;
      }
    } else if (isSshTunnelCredential) {
      const sshValidation = validateAndSerializeSshCredential(sshCredential, { required: false });
      if (sshValidation.error) {
        nextFieldErrors.secretValue = sshValidation.error;
        secretFocusTargetId =
          sshValidation.errorField === 'password'
            ? 'edit-ssh-credential-password'
            : 'edit-ssh-credential-private-key';
      } else {
        secretPayload = sshValidation.payload;
      }
    } else if (isTlsClientCert) {
      const tlsValidation = validateAndSerializeTlsClientCert(tlsClientCert, { required: false });
      if (tlsValidation.error) {
        if (tlsValidation.errorField === 'clientKey') {
          nextFieldErrors.tlsKey = tlsValidation.error;
          secretFocusTargetId = 'edit-tls-client-cert-private-key';
        } else {
          nextFieldErrors.tlsCert = tlsValidation.error;
          secretFocusTargetId = 'edit-tls-client-cert-certificate';
        }
      } else {
        secretPayload = tlsValidation.payload;
      }
    } else if (!isServerGenerated && secretValue.length > 0) {
      if (isBackupCert && !hasPemCertificateBlock(secretValue)) {
        nextFieldErrors.secretValue =
          'Enter a valid multi-line PEM certificate including -----BEGIN CERTIFICATE----- and -----END CERTIFICATE----- lines.';
      } else {
        secretPayload = secretValue;
      }
    }

    if (!trimmedReason) {
      nextFieldErrors.reason = 'An audit reason is required.';
    }

    if (
      nextFieldErrors.name ||
      nextFieldErrors.externalRef ||
      nextFieldErrors.secretValue ||
      nextFieldErrors.tlsCert ||
      nextFieldErrors.tlsKey ||
      nextFieldErrors.reason
    ) {
      setFieldErrors(nextFieldErrors);
      setServerError(null);
      if (nextFieldErrors.name) {
        focusFieldById('edit-secret-name');
      } else if (nextFieldErrors.externalRef) {
        focusFieldById('edit-secret-external-ref');
      } else if (nextFieldErrors.secretValue || nextFieldErrors.tlsCert || nextFieldErrors.tlsKey) {
        focusFieldById(secretFocusTargetId);
      } else {
        focusFieldById('edit-secret-reason');
      }
      return;
    }

    const hasNewValue = isExternalBackend ? externalRefChanged : secretPayload !== null;
    if (!nameChanged && !hasNewValue) {
      setFieldErrors({});
      setServerError(
        isExternalBackend
          ? 'Change the secret name or external secret reference to save.'
          : isServerGenerated
            ? 'Enter a new logical name to update this key.'
            : 'Change the secret name or enter a new secret value to save.',
      );
      return;
    }

    setFieldErrors({});
    setServerError(null);
    submittingRef.current = true;
    try {
      let pqcEncryptedSecret: PqcEncryptedEnvelope | null = null;
      if (!isExternalBackend && secretPayload !== null) {
        setSealing(true);
        let challengeRes = await apiCall('post', '/crypto/pqc-challenge');
        const pqcKeys = await apiCall('get', '/crypto/pqc-keys');
        if (pqcKeys.credential_kem.key_id !== challengeRes.key_id) {
          challengeRes = await apiCall('post', '/crypto/pqc-challenge');
        }
        pqcEncryptedSecret = await sealSecretForUpdate(
          pqcKeys.credential_kem,
          secret.id,
          secret.purpose,
          challengeRes.challenge,
          secretPayload,
        );
      }

      const updated = await updateKey.mutateAsync({
        secretId: secret.id,
        body: {
          name: nameChanged ? trimmedName : null,
          external_ref: externalRefChanged ? trimmedExternalRef : null,
          kek_id: null,
          pqc_encrypted_secret: pqcEncryptedSecret,
          reason: trimmedReason,
        },
      });
      setSecretValue('');
      setConnectionCredential(createEmptyConnectionCredential('raw'));
      setSshCredential(createEmptySshCredential('ssh_key'));
      setTlsClientCert(createEmptyTlsClientCert());
      setReason('');
      setFieldErrors({});
      setServerError(null);
      onUpdated(updated, hasNewValue);
    } catch (err) {
      setServerError(errorMessage(err));
    } finally {
      submittingRef.current = false;
      setSealing(false);
    }
  };

  return (
    <ModalDialog
      open={isOpen}
      onClose={handleClose}
      labelledBy="edit-secret-dialog-title"
      initialFocusRef={secret ? nameInputRef : undefined}
      preventClose={isSubmitting}
      header={
        isOpen ? (
          <div className="flex items-start justify-between border-b border-slate-200 px-5 py-3.5">
            <div>
              <h3 id="edit-secret-dialog-title" className="text-sm font-semibold text-slate-900">
                Edit Secret:{' '}
                <span className="font-mono">
                  {secret?.name ?? fallbackName ?? 'Removed secret'}
                </span>
              </h3>
              <p className="mt-0.5 text-xs text-slate-500">
                {secret
                  ? `Current version v${secret.version} · Purpose: ${purposeLabel}`
                  : 'Secret no longer available'}
              </p>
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
        ) : undefined
      }
      formProps={
        secret
          ? {
              noValidate: true,
              onSubmit: (e) => void handleSubmit(e),
              'aria-label': isExternalBackend
                ? 'Edit external secret reference'
                : 'Edit envelope-encrypted secret',
            }
          : undefined
      }
      bodyClassName="space-y-4 px-5 py-4"
      footer={
        isOpen ? (
          <div className="flex justify-end gap-2 border-t border-slate-200 px-5 py-3.5">
            <OutlinedButton
              disabled={isSubmitting}
              onClick={handleClose}
              className="hover:bg-slate-100"
            >
              {isRemoved ? 'Close' : 'Cancel'}
            </OutlinedButton>
            <ActionButton
              type={secret ? 'submit' : 'button'}
              tone="primary"
              disabled={isRemoved}
              pending={isSubmitting}
              pendingLabel={sealing ? 'Encrypting…' : 'Saving…'}
            >
              {submitLabel}
            </ActionButton>
          </div>
        ) : undefined
      }
    >
      {isRemoved ? (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-lg border border-rose-300 bg-rose-50 p-3 text-xs text-rose-900"
        >
          <TriangleExclamationPoint
            className="mt-0.5 h-4 w-4 shrink-0 text-rose-700"
            aria-hidden="true"
          />
          <div className="space-y-1">
            <p className="font-semibold">This secret was removed</p>
            <p>
              <span className="font-mono">{fallbackName ?? 'This secret'}</span> is no longer
              present on the server. Saving changes is disabled—close this dialog to return to the
              keys list.
            </p>
          </div>
        </div>
      ) : (
        secret && (
          <>
            <LiveStatusRegion
              message={
                serverChangedSummary
                  ? `This secret was updated on the server while you were editing (${serverChangedSummary}). Your unsaved inputs have been preserved.`
                  : null
              }
              tone="warning"
              icon={<Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />}
              className="rounded-lg border-amber-300 px-3 py-3 text-xs font-normal text-amber-900"
            />

            <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-600 leading-relaxed">
              {editImpact?.usageSummary ? (
                <>
                  {editImpact.usageSummary.prefix}
                  <span className="font-medium text-slate-800">
                    {editImpact.usageSummary.names.join(', ')}
                  </span>
                  . {editImpact.detail}
                </>
              ) : (
                editImpact?.detail
              )}
            </div>

            <FormField id="edit-secret-name" label="Secret Name" error={fieldErrors.name}>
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
                    if (serverError) setServerError(null);
                  }}
                  className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                />
              )}
            </FormField>

            {isExternalBackend ? (
              <ExternalSecretRefField
                key={secret.id}
                id="edit-secret-external-ref"
                backend={secret.storage_backend}
                value={externalRef}
                onChange={(nextValue) => {
                  setExternalRef(nextValue);
                  if (fieldErrors.externalRef) {
                    setFieldErrors((prev) => ({ ...prev, externalRef: undefined }));
                  }
                  if (serverError) setServerError(null);
                }}
                error={fieldErrors.externalRef}
                onClearError={() => {
                  if (fieldErrors.externalRef) {
                    setFieldErrors((prev) => ({ ...prev, externalRef: undefined }));
                  }
                  if (serverError) setServerError(null);
                }}
                disabled={isSubmitting}
                hint={`Stored in ${formatSecretBackendLabel(secret.storage_backend)}. ${getSecretBackendMetadata(secret.storage_backend).refHelper} Secret plaintext is never stored in Unbak.`}
              />
            ) : isServerGenerated ? (
              <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
                Key material for <span className="font-medium text-slate-800">{purposeLabel}</span>{' '}
                is generated on the server and cannot be overwritten manually. You can update the
                logical name here, or use <span className="font-semibold">Rotate</span> to re-wrap
                the DEK under a target KEK.
              </p>
            ) : isConnectionCredential ? (
              <ConnectionCredentialFields
                idPrefix="edit-connection-credential"
                variant="edit"
                value={connectionCredential}
                onChange={(next) => {
                  setConnectionCredential(next);
                  if (fieldErrors.secretValue || fieldErrors.connectionCredentialField) {
                    setFieldErrors((prev) => ({
                      ...prev,
                      secretValue: undefined,
                      connectionCredentialField: undefined,
                    }));
                  }
                  if (serverError) setServerError(null);
                }}
                error={fieldErrors.secretValue}
                errorField={fieldErrors.connectionCredentialField}
                disabled={isSubmitting}
              />
            ) : isSshTunnelCredential ? (
              <SshCredentialFields
                idPrefix="edit-ssh-credential"
                variant="edit"
                value={sshCredential}
                onChange={(next) => {
                  setSshCredential(next);
                  if (fieldErrors.secretValue) {
                    setFieldErrors((prev) => ({ ...prev, secretValue: undefined }));
                  }
                  if (serverError) setServerError(null);
                }}
                error={fieldErrors.secretValue}
                disabled={isSubmitting}
              />
            ) : isTlsClientCert ? (
              <TlsClientCertFields
                idPrefix="edit-tls-client-cert"
                variant="edit"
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
                  if (serverError) setServerError(null);
                }}
                certificateError={fieldErrors.tlsCert}
                privateKeyError={fieldErrors.tlsKey}
                disabled={isSubmitting}
              />
            ) : (
              <FormField
                id="edit-secret-value"
                label="New Secret Value (write-only)"
                error={fieldErrors.secretValue}
                hint={
                  <span className="flex items-start gap-1.5">
                    <Lock
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400"
                      aria-hidden="true"
                    />
                    <span>
                      {isBackupCert
                        ? 'Leave blank to keep the current certificate. Sealed in browser with ML-KEM-768 before upload with line breaks preserved.'
                        : 'Sealed in browser with ML-KEM-768 before upload. Plaintext is never shown again.'}
                    </span>
                  </span>
                }
              >
                {(controlProps) =>
                  isBackupCert ? (
                    <TextArea
                      {...controlProps}
                      rows={5}
                      spellCheck={false}
                      value={secretValue}
                      onChange={(e) => {
                        setSecretValue(e.target.value);
                        if (fieldErrors.secretValue) {
                          setFieldErrors((prev) => ({ ...prev, secretValue: undefined }));
                        }
                        if (serverError) setServerError(null);
                      }}
                      placeholder={'-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----'}
                      className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs font-mono"
                    />
                  ) : (
                    <TextInput
                      {...controlProps}
                      type="password"
                      autoComplete="new-password"
                      value={secretValue}
                      onChange={(e) => {
                        setSecretValue(e.target.value);
                        if (fieldErrors.secretValue) {
                          setFieldErrors((prev) => ({ ...prev, secretValue: undefined }));
                        }
                        if (serverError) setServerError(null);
                      }}
                      placeholder="Leave blank to keep current secret value"
                      className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                    />
                  )
                }
              </FormField>
            )}

            <FormField
              id="edit-secret-reason"
              label="Update Reason (audited)"
              error={fieldErrors.reason}
            >
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  type="text"
                  required
                  value={reason}
                  onChange={(e) => {
                    setReason(e.target.value);
                    if (fieldErrors.reason) {
                      setFieldErrors((prev) => ({ ...prev, reason: undefined }));
                    }
                    if (serverError) setServerError(null);
                  }}
                  placeholder={
                    isTlsClientCert
                      ? 'e.g. Quarterly PostgreSQL mTLS client certificate rotation'
                      : isBackupCert
                        ? 'e.g. Annual TDE backup certificate rotation'
                        : isSshTunnelCredential
                          ? 'e.g. Quarterly bastion SSH key rotation'
                          : 'e.g. Quarterly database password rotation'
                  }
                  className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
                />
              )}
            </FormField>

            <FormErrorSummary error={serverError} />
          </>
        )
      )}
    </ModalDialog>
  );
}
