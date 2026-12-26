import { useRef, useState, type SubmitEvent } from 'react';
import { KeyRound, Lock, X } from 'lucide-react';
import { errorMessage } from '../api/client';
import { useCreateKey, useKeyMetadata } from '../api/hooks';
import type { PqcEncryptedEnvelope, SecretRef } from '../api/types';
import { hasPemCertificateBlock } from '../lib/pemValidation';
import { acquirePqcChallengeContext } from '../lib/pqcChallenge';
import { sealSecretForUpload } from '../lib/secretEnvelope';
import {
  FormErrorSummary,
  FormField,
  OutlinedButton,
  Select,
  TextArea,
  TextInput,
  focusFieldById,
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

const SECRET_PURPOSES = [
  {
    value: 'tokenization',
    label: 'Tokenization key (server-generated 256-bit)',
    serverGenerated: true,
  },
  {
    value: 'date_shift',
    label: 'Date-shift key (server-generated 256-bit)',
    serverGenerated: true,
  },
  {
    value: 'fake_seed',
    label: 'Fake-data seed key (server-generated 256-bit)',
    serverGenerated: true,
  },
  {
    value: 'connection_credential',
    label: 'Connection credential (envelope-encrypted)',
    serverGenerated: false,
  },
  {
    value: 'backup_cert',
    label: 'Backup / TDE certificate (envelope-encrypted)',
    serverGenerated: false,
  },
  {
    value: 'webhook_signing',
    label: 'Webhook signing secret (envelope-encrypted)',
    serverGenerated: false,
  },
  {
    value: 'smtp_credential',
    label: 'SMTP relay credential (envelope-encrypted)',
    serverGenerated: false,
  },
  {
    value: 'ssh_tunnel_credential',
    label: 'SSH tunnel credential (private key or password)',
    serverGenerated: false,
  },
  {
    value: 'tls_client_cert',
    label: 'TLS client certificate (mTLS, envelope-encrypted)',
    serverGenerated: false,
  },
] as const;

export type SecretPurposeValue = (typeof SECRET_PURPOSES)[number]['value'];

export interface CreateSecretDialogProps {
  open: boolean;
  defaultPurpose?: SecretPurposeValue;
  defaultSshCredentialMode?: SshCredentialMode;
  defaultConnectionCredentialFormat?: ConnectionCredentialFormat;
  allowedPurposes?: readonly SecretPurposeValue[];
  title?: string;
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
  allowedPurposes,
  title = 'New Envelope-Encrypted Secret',
  onClose,
  onCreated,
}: CreateSecretDialogProps) {
  const availablePurposes =
    allowedPurposes && allowedPurposes.length > 0
      ? SECRET_PURPOSES.filter((p) => allowedPurposes.includes(p.value))
      : SECRET_PURPOSES;
  const effectiveDefaultPurpose = availablePurposes.some((p) => p.value === defaultPurpose)
    ? defaultPurpose
    : (availablePurposes[0]?.value ?? defaultPurpose);

  const createKey = useCreateKey();
  const keyMetadata = useKeyMetadata(open);
  const activeKekId = keyMetadata.data?.active_kek_id ?? '';
  const [name, setName] = useState('');
  const [purpose, setPurpose] = useState<string>(effectiveDefaultPurpose);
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
    secretValue?: string;
    connectionCredentialField?: ConnectionCredentialErrorField;
    tlsCert?: string;
    tlsKey?: string;
  }>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  const syncKey = `${open}:${effectiveDefaultPurpose}:${defaultSshCredentialMode}:${defaultConnectionCredentialFormat}`;
  if (syncKey !== prevSyncKey) {
    setPrevSyncKey(syncKey);
    if (open) {
      setName('');
      setPurpose(effectiveDefaultPurpose);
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
  const isConnectionCredential = purpose === 'connection_credential';
  const isBackupCert = purpose === 'backup_cert';
  const isTlsClientCert = purpose === 'tls_client_cert';
  const isSshTunnelCredential = purpose === 'ssh_tunnel_credential';

  const handleClose = () => {
    setName('');
    setSecretValue('');
    setConnectionCredential(createEmptyConnectionCredential(defaultConnectionCredentialFormat));
    setSshCredential(createEmptySshCredential(defaultSshCredentialMode));
    setTlsClientCert(createEmptyTlsClientCert());
    onClose();
  };

  const handleSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedName = name.trim();
    const trimmedKek = displayedKekId.trim();
    const nextFieldErrors: {
      name?: string;
      secretValue?: string;
      connectionCredentialField?: ConnectionCredentialErrorField;
      tlsCert?: string;
      tlsKey?: string;
    } = {};
    let focusTargetId = 'secret-value';
    let secretPayload: string | null = null;

    if (!trimmedName) {
      nextFieldErrors.name = 'Secret name is required.';
    }
    if (!isServerGenerated) {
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
    let pqcEncryptedSecret: PqcEncryptedEnvelope | null = null;

    if (!isServerGenerated && secretPayload !== null) {
      try {
        setSealing(true);
        const { kemKey, challenges } = await acquirePqcChallengeContext();
        pqcEncryptedSecret = await sealSecretForUpload(
          kemKey,
          trimmedName,
          purpose,
          challenges[0]!.challenge,
          secretPayload,
        );
      } catch (err) {
        setServerError(errorMessage(err));
        return;
      } finally {
        setSealing(false);
      }
    }

    createKey.mutate(
      {
        name: trimmedName,
        purpose,
        kek_id: trimmedKek || null,
        ciphertext_hex: null,
        wrapped_dek_hex: null,
        pqc_encrypted_secret: pqcEncryptedSecret,
      },
      {
        onSuccess: (created) => {
          setName('');
          setSecretValue('');
          setConnectionCredential(
            createEmptyConnectionCredential(defaultConnectionCredentialFormat),
          );
          setSshCredential(createEmptySshCredential(defaultSshCredentialMode));
          setTlsClientCert(createEmptyTlsClientCert());
          setFieldErrors({});
          setServerError(null);
          onCreated(created);
        },
        onError: (err) => setServerError(errorMessage(err)),
      },
    );
  };

  return (
    <ModalDialog
      open={open}
      onClose={handleClose}
      labelledBy="create-secret-dialog-title"
      initialFocusRef={nameInputRef}
      preventClose={isSubmitting}
      header={
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-indigo-600" aria-hidden="true" />
            <h2 id="create-secret-dialog-title" className="text-sm font-semibold text-slate-900">
              {title}
            </h2>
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
            className="rounded-full px-3.5 py-1.5 text-xs font-medium hover:bg-slate-100"
          >
            Cancel
          </OutlinedButton>
          <button
            type="submit"
            disabled={isSubmitting}
            className="rounded-full bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            {isSubmitting ? 'Encrypting…' : isServerGenerated ? 'Generate Key' : 'Save Secret'}
          </button>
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
            setPurpose(e.target.value);
            setSecretValue('');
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
              {p.label}
            </option>
          ))}
        </Select>
      </div>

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

      {isServerGenerated ? (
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
