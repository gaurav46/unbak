import { useEffect, useRef, useState, type FormEvent } from 'react';
import { KeyRound, Lock, X } from 'lucide-react';
import { apiCall, errorMessage } from '../api/client';
import { useCreateKey } from '../api/hooks';
import type { PqcEncryptedEnvelope, SecretRef } from '../api/types';
import { sealSecretForUpload } from '../lib/secretEnvelope';
import { OutlinedButton, Select, TextInput } from './FormControls';

export const SECRET_PURPOSES = [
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
  title?: string;
  onClose: () => void;
  onCreated: (secret: SecretRef) => void;
}

/**
 * Reusable modal dialog for creating server-generated 256-bit keys or envelope-encrypted secrets
 * via `POST /api/keys` (ADR 0008). Secret plaintext is sealed in the browser and cleared
 * immediately on submission; it is never logged, returned, or displayed.
 */
export function CreateSecretDialog({
  open,
  defaultPurpose = 'connection_credential',
  title = 'New Envelope-Encrypted Secret',
  onClose,
  onCreated,
}: CreateSecretDialogProps) {
  const createKey = useCreateKey();
  const [name, setName] = useState('');
  const [purpose, setPurpose] = useState<string>(defaultPurpose);
  const [prevSyncKey, setPrevSyncKey] = useState<string>(`${open}:${defaultPurpose}`);
  const [kekId, setKekId] = useState('kek-primary-2026');
  const [secretValue, setSecretValue] = useState('');
  const [sealing, setSealing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const syncKey = `${open}:${defaultPurpose}`;
  if (syncKey !== prevSyncKey) {
    setPrevSyncKey(syncKey);
    if (open) {
      setPurpose(defaultPurpose);
      setError(null);
    }
  }

  useEffect(() => {
    if (!open) return;
    previouslyFocusedRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    nameInputRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      previouslyFocusedRef.current?.focus();
    };
  }, [open]);

  if (!open) return null;

  const selectedMeta = SECRET_PURPOSES.find((p) => p.value === purpose);
  const isServerGenerated = selectedMeta?.serverGenerated ?? false;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedName = name.trim();
    const trimmedKek = kekId.trim();
    if (!trimmedName || !trimmedKek) {
      setError('Secret name and KEK ID are required.');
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
        // Clear plaintext from React state immediately after sealing.
        setSecretValue('');
        setSealing(false);
      }
    }

    createKey.mutate(
      {
        name: trimmedName,
        purpose,
        kek_id: trimmedKek,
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
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-secret-dialog-title"
        className="w-full max-w-md rounded-xl border border-slate-200 bg-white shadow-xl"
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
            onClick={onClose}
            className="rounded-lg p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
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
              {SECRET_PURPOSES.map((p) => (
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
              required
              value={kekId}
              onChange={(e) => setKekId(e.target.value)}
              placeholder="kek-primary-2026"
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
            />
          </div>

          {isServerGenerated ? (
            <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
              A 256-bit key is generated on the server using the OS CSPRNG and stored wrapped under{' '}
              <span className="font-mono">{kekId || 'KEK'}</span> (AES-256-GCM). Plaintext is never
              returned.
            </p>
          ) : (
            <div>
              <label htmlFor="secret-value" className="block text-xs font-medium text-slate-700">
                Secret Value (write-only)
              </label>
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
              onClick={onClose}
              className="rounded-full px-3.5 py-1.5 text-xs font-medium hover:bg-slate-100"
            >
              Cancel
            </OutlinedButton>
            <button
              type="submit"
              disabled={createKey.isPending || sealing}
              className="rounded-full bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {createKey.isPending || sealing
                ? 'Encrypting…'
                : isServerGenerated
                  ? 'Generate Key'
                  : 'Save Secret'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
