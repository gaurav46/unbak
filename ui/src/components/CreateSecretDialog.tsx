import { useRef, useState, type FormEvent } from 'react';
import { KeyRound, Lock, X } from 'lucide-react';
import { apiCall, errorMessage } from '../api/client';
import { useCreateKey, useKeyMetadata } from '../api/hooks';
import type { PqcEncryptedEnvelope, SecretRef } from '../api/types';
import { sealSecretForUpload } from '../lib/secretEnvelope';
import { OutlinedButton, Select, TextArea, TextInput } from './FormControls';
import { ModalDialog } from './ModalDialog';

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
] as const;

export type SecretPurposeValue = (typeof SECRET_PURPOSES)[number]['value'];

export interface CreateSecretDialogProps {
  open: boolean;
  defaultPurpose?: SecretPurposeValue;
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
  const [prevSyncKey, setPrevSyncKey] = useState<string>(`${open}:${effectiveDefaultPurpose}`);
  const [kekId, setKekId] = useState('');
  const [kekIdTouched, setKekIdTouched] = useState(false);
  const [secretValue, setSecretValue] = useState('');
  const [sealing, setSealing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  const syncKey = `${open}:${effectiveDefaultPurpose}`;
  if (syncKey !== prevSyncKey) {
    setPrevSyncKey(syncKey);
    if (open) {
      setName('');
      setPurpose(effectiveDefaultPurpose);
      setKekId('');
      setKekIdTouched(false);
      setSecretValue('');
      setError(null);
    } else {
      setName('');
      setSecretValue('');
    }
  }

  const displayedKekId = kekIdTouched ? kekId : activeKekId;
  const isSubmitting = createKey.isPending || sealing;
  const selectedMeta = availablePurposes.find((p) => p.value === purpose);
  const isServerGenerated = selectedMeta?.serverGenerated ?? false;
  const isMultiLineCertificate = purpose === 'backup_cert';

  const handleClose = () => {
    setName('');
    setSecretValue('');
    onClose();
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedName = name.trim();
    const trimmedKek = displayedKekId.trim();
    if (!trimmedName) {
      setError('Secret name is required.');
      return;
    }
    if (!isServerGenerated && !secretValue.trim()) {
      setError('Enter the credential or certificate secret to envelope-encrypt.');
      return;
    }

    setError(null);
    let pqcEncryptedSecret: PqcEncryptedEnvelope | null = null;

    if (!isServerGenerated) {
      try {
        setSealing(true);
        let challengeRes = await apiCall('post', '/crypto/pqc-challenge');
        const pqcKeys = await apiCall('get', '/crypto/pqc-keys');
        if (pqcKeys.credential_kem.key_id !== challengeRes.key_id) {
          challengeRes = await apiCall('post', '/crypto/pqc-challenge');
        }
        pqcEncryptedSecret = await sealSecretForUpload(
          pqcKeys.credential_kem,
          trimmedName,
          purpose,
          challengeRes.challenge,
          secretValue,
        );
      } catch (err) {
        setError(errorMessage(err));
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
          setError(null);
          onCreated(created);
        },
        onError: (err) => setError(errorMessage(err)),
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
    >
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

      <form
        onSubmit={(e) => void handleSubmit(e)}
        aria-label="Create envelope-encrypted key or secret"
        className="space-y-3.5 px-5 py-4"
      >
        <div>
          <label htmlFor="secret-name" className="block text-xs font-medium text-slate-700">
            Secret Name
          </label>
          <TextInput
            ref={nameInputRef}
            id="secret-name"
            type="text"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={
              isServerGenerated ? 'e.g. clinical-token-key' : 'e.g. s3-clinical-backups-cred'
            }
            className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
          />
        </div>

        <div>
          <label htmlFor="secret-purpose" className="block text-xs font-medium text-slate-700">
            Purpose
          </label>
          <Select
            id="secret-purpose"
            value={purpose}
            onChange={(e) => {
              setPurpose(e.target.value);
              setError(null);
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
          <p className="mt-1 text-[11px] text-slate-500">
            {activeKekId ? (
              <>
                Server active KEK: <span className="font-mono">{activeKekId}</span>. Leave blank to
                use the active KEK.
              </>
            ) : (
              'Leave blank to use the server active KEK.'
            )}
          </p>
        </div>

        {isServerGenerated ? (
          <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
            A 256-bit key is generated on the server using the OS CSPRNG and stored wrapped under{' '}
            <span className="font-mono">
              {displayedKekId || activeKekId || 'the server active KEK'}
            </span>{' '}
            (AES-256-GCM). Plaintext is never returned.
          </p>
        ) : (
          <div>
            <label htmlFor="secret-value" className="block text-xs font-medium text-slate-700">
              Secret Value (write-only)
            </label>
            {isMultiLineCertificate ? (
              <TextArea
                id="secret-value"
                rows={5}
                required
                spellCheck={false}
                value={secretValue}
                onChange={(e) => setSecretValue(e.target.value)}
                placeholder={'-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----'}
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs font-mono"
              />
            ) : (
              <TextInput
                id="secret-value"
                type="password"
                autoComplete="new-password"
                required
                value={secretValue}
                onChange={(e) => setSecretValue(e.target.value)}
                placeholder="Password, access key, or certificate secret"
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
            <p className="mt-1 flex items-center gap-1 text-[11px] text-slate-500">
              <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
              Envelope-encrypted before storage (ADR 0008); plaintext is never shown again.
            </p>
          </div>
        )}

        {error && (
          <div role="alert" className="text-xs text-rose-700">
            {error}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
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
      </form>
    </ModalDialog>
  );
}
