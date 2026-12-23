import { useRef, useState, type SubmitEvent } from 'react';
import { Lock, X } from 'lucide-react';
import { apiCall, errorMessage } from '../api/client';
import { useUpdateKey } from '../api/hooks';
import type { PqcEncryptedEnvelope, SecretRef, SecretUsageRef } from '../api/types';
import { sealSecretForUpdate } from '../lib/secretEnvelope';
import { ActionButton, OutlinedButton, TextArea, TextInput } from './FormControls';
import { ModalDialog } from './ModalDialog';
import {
  SshCredentialFields,
  createEmptySshCredential,
  isValidPemBlock,
  validateAndSerializeSshCredential,
  type SshCredentialValue,
} from './SshCredentialFields';

const SERVER_GENERATED_PURPOSES = new Set([
  'tokenization',
  'date_shift',
  'fake_seed',
  'audit_signing',
  'token_signing',
  'credential_kem',
]);

export function formatUsageChipLabel(usage: SecretUsageRef): string {
  if (usage.resource_kind === 'connection') {
    return `Conn: ${usage.resource_name}`;
  }
  if (usage.resource_kind === 'sink') {
    return `Sink: ${usage.resource_name}`;
  }
  if (usage.resource_kind === 'notification_channel') {
    return `Alert: ${usage.resource_name}`;
  }
  if (usage.resource_kind === 'policy') {
    return `Policy: ${usage.resource_name}`;
  }
  if (usage.resource_kind === 'probe_job') {
    return `Probe: ${usage.resource_name}`;
  }
  return `${usage.resource_kind}: ${usage.resource_name}`;
}

function summarizeUsageImpact(usedBy: readonly SecretUsageRef[]): {
  prefix: string;
  names: string[];
} | null {
  if (usedBy.length === 0) return null;
  const connections = usedBy.filter((u) => u.resource_kind === 'connection');
  const sinks = usedBy.filter((u) => u.resource_kind === 'sink');
  const parts: string[] = [];
  if (connections.length > 0) {
    parts.push(`${connections.length} ${connections.length === 1 ? 'connection' : 'connections'}`);
  }
  if (sinks.length > 0) {
    parts.push(`${sinks.length} ${sinks.length === 1 ? 'sink' : 'sinks'}`);
  }
  const other = usedBy.length - connections.length - sinks.length;
  if (other > 0) {
    parts.push(`${other} ${other === 1 ? 'resource' : 'resources'}`);
  }
  return {
    prefix: `Used by ${parts.join(' and ')}: `,
    names: usedBy.map((u) => u.resource_name),
  };
}

export interface EditSecretDialogProps {
  secret: SecretRef | null;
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
export function EditSecretDialog({ secret, onClose, onUpdated }: EditSecretDialogProps) {
  const updateKey = useUpdateKey();
  const [name, setName] = useState('');
  const [secretValue, setSecretValue] = useState('');
  const [sshCredential, setSshCredential] = useState<SshCredentialValue>(() =>
    createEmptySshCredential('ssh_key'),
  );
  const [reason, setReason] = useState('');
  const [sealing, setSealing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [prevSecretKey, setPrevSecretKey] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  const secretKey = secret ? `${secret.id}:${secret.version}:${secret.name}` : null;
  if (secretKey !== prevSecretKey) {
    setPrevSecretKey(secretKey);
    if (secret) {
      setName(secret.name);
      setSecretValue('');
      setSshCredential(createEmptySshCredential('ssh_key'));
      setReason('');
      setError(null);
    } else {
      setSecretValue('');
      setSshCredential(createEmptySshCredential('ssh_key'));
      setReason('');
      setError(null);
    }
  }

  const isSubmitting = updateKey.isPending || sealing;
  const isServerGenerated = secret ? SERVER_GENERATED_PURPOSES.has(secret.purpose) : false;
  const isMultiLineCertificate =
    secret?.purpose === 'backup_cert' || secret?.purpose === 'tls_client_cert';
  const isSshTunnelCredential = secret?.purpose === 'ssh_tunnel_credential';
  const usageSummary = secret ? summarizeUsageImpact(secret.used_by ?? []) : null;

  const handleClose = () => {
    setSecretValue('');
    setSshCredential(createEmptySshCredential('ssh_key'));
    setReason('');
    setError(null);
    onClose();
  };

  const handleSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!secret) return;

    const trimmedName = name.trim();
    const trimmedReason = reason.trim();
    const nameChanged = trimmedName !== secret.name;

    if (!trimmedName) {
      setError('Secret name is required.');
      return;
    }
    if (!trimmedReason) {
      setError('An audit reason is required.');
      return;
    }

    let secretPayload: string | null = null;
    if (isSshTunnelCredential) {
      const sshValidation = validateAndSerializeSshCredential(sshCredential, { required: false });
      if (sshValidation.error) {
        setError(sshValidation.error);
        return;
      }
      secretPayload = sshValidation.payload;
    } else if (!isServerGenerated && secretValue.length > 0) {
      if (isMultiLineCertificate && !isValidPemBlock(secretValue)) {
        setError(
          'Enter a valid multi-line PEM certificate including -----BEGIN and -----END lines.',
        );
        return;
      }
      secretPayload = secretValue;
    }

    const hasNewValue = secretPayload !== null;
    if (!nameChanged && !hasNewValue) {
      setError(
        isServerGenerated
          ? 'Enter a new logical name to update this key.'
          : 'Change the secret name or enter a new secret value to save.',
      );
      return;
    }

    setError(null);
    let pqcEncryptedSecret: PqcEncryptedEnvelope | null = null;

    if (secretPayload !== null) {
      try {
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
      } catch (err) {
        setError(errorMessage(err));
        return;
      } finally {
        setSealing(false);
      }
    }

    updateKey.mutate(
      {
        secretId: secret.id,
        body: {
          name: nameChanged ? trimmedName : null,
          kek_id: null,
          pqc_encrypted_secret: pqcEncryptedSecret,
          reason: trimmedReason,
        },
      },
      {
        onSuccess: (updated) => {
          setSecretValue('');
          setSshCredential(createEmptySshCredential('ssh_key'));
          setReason('');
          setError(null);
          onUpdated(updated, hasNewValue);
        },
        onError: (err) => setError(errorMessage(err)),
      },
    );
  };

  return (
    <ModalDialog
      open={secret !== null}
      onClose={handleClose}
      labelledBy="edit-secret-dialog-title"
      initialFocusRef={nameInputRef}
      preventClose={isSubmitting}
      header={
        secret ? (
          <div className="flex items-start justify-between border-b border-slate-200 px-5 py-3.5">
            <div>
              <h3 id="edit-secret-dialog-title" className="text-sm font-semibold text-slate-900">
                Edit Secret: <span className="font-mono">{secret.name}</span>
              </h3>
              <p className="mt-0.5 text-xs text-slate-500">
                Current version v{secret.version} · Purpose: {secret.purpose}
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
              onSubmit: (e) => void handleSubmit(e),
              'aria-label': 'Edit envelope-encrypted secret',
            }
          : undefined
      }
      bodyClassName="space-y-4 px-5 py-4"
      footer={
        secret ? (
          <div className="flex justify-end gap-2 border-t border-slate-200 px-5 py-3.5">
            <OutlinedButton
              disabled={isSubmitting}
              onClick={handleClose}
              className="rounded-full px-3.5 py-1.5 text-xs font-medium hover:bg-slate-100"
            >
              Cancel
            </OutlinedButton>
            <ActionButton
              type="submit"
              tone="primary"
              pending={isSubmitting}
              pendingLabel={sealing ? 'Encrypting…' : 'Saving…'}
              className="rounded-full px-3.5 py-1.5 text-xs font-semibold"
            >
              {!isServerGenerated ? 'Save & Encrypt' : 'Save Changes'}
            </ActionButton>
          </div>
        ) : undefined
      }
    >
      {secret && (
        <>
          <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-600 leading-relaxed">
            {usageSummary ? (
              <>
                {usageSummary.prefix}
                <span className="font-medium text-slate-800">{usageSummary.names.join(', ')}</span>.
                Saving a new credential updates dependent jobs without recreating connections.
              </>
            ) : (
              'Not currently referenced by any connection or sink.'
            )}
          </div>

          <div>
            <label htmlFor="edit-secret-name" className="block text-xs font-medium text-slate-700">
              Secret Name
            </label>
            <TextInput
              ref={nameInputRef}
              id="edit-secret-name"
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
            />
          </div>

          {isServerGenerated ? (
            <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
              Key material for <span className="font-mono">{secret.purpose}</span> keys is generated
              on the server and cannot be overwritten manually. You can update the logical name
              here, or use <span className="font-semibold">Rotate</span> to re-wrap the DEK under a
              target KEK.
            </p>
          ) : isSshTunnelCredential ? (
            <SshCredentialFields
              idPrefix="edit-ssh-credential"
              variant="edit"
              value={sshCredential}
              onChange={(next) => {
                setSshCredential(next);
                if (error) setError(null);
              }}
              disabled={isSubmitting}
            />
          ) : (
            <div>
              <label
                htmlFor="edit-secret-value"
                className="block text-xs font-medium text-slate-700"
              >
                New Secret Value (write-only)
              </label>
              {isMultiLineCertificate ? (
                <TextArea
                  id="edit-secret-value"
                  rows={5}
                  spellCheck={false}
                  value={secretValue}
                  onChange={(e) => setSecretValue(e.target.value)}
                  placeholder={'-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----'}
                  className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs font-mono"
                />
              ) : (
                <TextInput
                  id="edit-secret-value"
                  type="password"
                  autoComplete="new-password"
                  value={secretValue}
                  onChange={(e) => setSecretValue(e.target.value)}
                  placeholder="Leave blank to keep current secret value"
                  className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                />
              )}
              <p className="mt-1.5 flex items-start gap-1.5 text-[11px] text-slate-500">
                <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
                <span>
                  {isMultiLineCertificate
                    ? 'Leave blank to keep the current certificate. Sealed in browser with ML-KEM-768 before upload with line breaks preserved.'
                    : 'Sealed in browser with ML-KEM-768 before upload. Plaintext is never shown again.'}
                </span>
              </p>
            </div>
          )}

          <div>
            <label
              htmlFor="edit-secret-reason"
              className="block text-xs font-medium text-slate-700"
            >
              Update Reason (audited)
            </label>
            <TextInput
              id="edit-secret-reason"
              type="text"
              required
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={
                isMultiLineCertificate
                  ? 'e.g. Annual TDE backup certificate rotation'
                  : isSshTunnelCredential
                    ? 'e.g. Quarterly bastion SSH key rotation'
                    : 'e.g. Quarterly database password rotation'
              }
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
            />
          </div>

          {error && (
            <div role="alert" className="text-xs text-rose-700">
              {error}
            </div>
          )}
        </>
      )}
    </ModalDialog>
  );
}
