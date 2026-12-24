import { Check, Lock } from 'lucide-react';
import { FormField, TextArea, TextInput } from './FormControls';

export type SshCredentialMode = 'ssh_key' | 'password';

export interface SshCredentialValue {
  mode: SshCredentialMode;
  privateKey: string;
  passphrase: string;
  password: string;
}

export function createEmptySshCredential(mode: SshCredentialMode = 'ssh_key'): SshCredentialValue {
  return {
    mode,
    privateKey: '',
    passphrase: '',
    password: '',
  };
}

const PEM_BEGIN_LINE = /^-----BEGIN [A-Za-z0-9][A-Za-z0-9 ._/]*-----$/;
const PEM_END_LINE = /^-----END [A-Za-z0-9][A-Za-z0-9 ._/]*-----$/;

export function isValidPemBlock(value: string): boolean {
  const normalized = value.replace(/\r\n?/g, '\n').trim();
  if (!normalized.includes('\n')) {
    return false;
  }
  const lines = normalized.split('\n').map((line) => line.trim());
  const beginIndex = lines.findIndex((line) => PEM_BEGIN_LINE.test(line));
  if (beginIndex === -1) {
    return false;
  }
  for (let i = lines.length - 1; i > beginIndex; i -= 1) {
    if (PEM_END_LINE.test(lines[i] ?? '')) {
      return true;
    }
  }
  return false;
}

export interface SshCredentialValidationResult {
  payload: string | null;
  error: string | null;
  errorField?: 'privateKey' | 'password';
}

/**
 * Validates and serializes SSH tunnel credential fields right before client-side ML-KEM-768 sealing.
 *
 * Matches `SshTunnelCredentials::from_secret_bytes` in `crates/unbak-worker/src/ssh.rs`:
 * - `ssh_key` without passphrase -> raw multi-line PEM private key (line breaks preserved).
 * - `ssh_key` with non-empty passphrase -> JSON `{"private_key": "...", "passphrase": "..."}`.
 * - `password` -> raw bastion password string.
 */
export function validateAndSerializeSshCredential(
  value: SshCredentialValue,
  options: { required: boolean },
): SshCredentialValidationResult {
  if (value.mode === 'ssh_key') {
    const hasKey = value.privateKey.trim().length > 0;
    const hasPassphrase = value.passphrase.length > 0;

    if (!hasKey && hasPassphrase) {
      return {
        payload: null,
        error: 'Enter the SSH private key alongside the passphrase.',
        errorField: 'privateKey',
      };
    }
    if (!hasKey) {
      if (options.required) {
        return {
          payload: null,
          error: 'Enter a multi-line PEM SSH private key.',
          errorField: 'privateKey',
        };
      }
      return { payload: null, error: null };
    }
    if (!isValidPemBlock(value.privateKey)) {
      return {
        payload: null,
        error: 'Enter a valid multi-line PEM private key including -----BEGIN and -----END lines.',
        errorField: 'privateKey',
      };
    }

    const payload = hasPassphrase
      ? JSON.stringify({
          private_key: value.privateKey,
          passphrase: value.passphrase,
        })
      : value.privateKey;
    return { payload, error: null };
  }

  const hasPassword = value.password.length > 0;
  if (!hasPassword) {
    if (options.required) {
      return {
        payload: null,
        error: 'Enter the bastion password to encrypt.',
        errorField: 'password',
      };
    }
    return { payload: null, error: null };
  }
  return { payload: value.password, error: null };
}

export interface SshCredentialFieldsProps {
  idPrefix: string;
  variant: 'create' | 'edit';
  value: SshCredentialValue;
  onChange: (next: SshCredentialValue) => void;
  error?: string | null;
  disabled?: boolean;
}

export function SshCredentialFields({
  idPrefix,
  variant,
  value,
  onChange,
  error,
  disabled = false,
}: SshCredentialFieldsProps) {
  const isEdit = variant === 'edit';
  const privateKeyId = `${idPrefix}-private-key`;
  const passphraseId = `${idPrefix}-passphrase`;
  const passwordId = `${idPrefix}-password`;

  return (
    <div className="space-y-3.5">
      <div>
        <span className="block text-xs font-medium text-slate-700">Credential Type</span>
        <div
          role="group"
          aria-label="Credential Type"
          className="mt-1.5 inline-flex overflow-hidden rounded-lg border border-outline"
        >
          <button
            type="button"
            disabled={disabled}
            aria-pressed={value.mode === 'ssh_key'}
            onClick={() => onChange({ ...value, mode: 'ssh_key' })}
            className={`inline-flex items-center gap-1.5 border-r border-outline px-3.5 py-1.5 text-xs font-medium transition-colors focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-solid focus-visible:outline-indigo-700 disabled:opacity-50 ${
              value.mode === 'ssh_key'
                ? 'bg-indigo-100 text-indigo-900 font-semibold'
                : 'bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            {value.mode === 'ssh_key' && (
              <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            )}
            <span>SSH Private Key</span>
          </button>
          <button
            type="button"
            disabled={disabled}
            aria-pressed={value.mode === 'password'}
            onClick={() => onChange({ ...value, mode: 'password' })}
            className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium transition-colors focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-solid focus-visible:outline-indigo-700 disabled:opacity-50 ${
              value.mode === 'password'
                ? 'bg-indigo-100 text-indigo-900 font-semibold'
                : 'bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            {value.mode === 'password' && (
              <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            )}
            <span>Bastion Password</span>
          </button>
        </div>
      </div>

      {value.mode === 'ssh_key' ? (
        <>
          <FormField
            id={privateKeyId}
            label={isEdit ? 'New SSH Private Key (write-only)' : 'SSH Private Key (write-only)'}
            error={error}
          >
            {(controlProps) => (
              <TextArea
                {...controlProps}
                rows={5}
                required={!isEdit}
                disabled={disabled}
                spellCheck={false}
                value={value.privateKey}
                onChange={(e) => onChange({ ...value, privateKey: e.target.value })}
                placeholder={
                  '-----BEGIN OPENSSH PRIVATE KEY-----\n...\n-----END OPENSSH PRIVATE KEY-----'
                }
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs font-mono"
              />
            )}
          </FormField>

          <FormField
            id={passphraseId}
            label="Key Passphrase (optional)"
            hint={
              <span className="flex items-start gap-1.5">
                <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
                <span>
                  {isEdit
                    ? 'Leave blank to keep the current credential. Encrypted in your browser before upload with line breaks preserved. Plaintext is never shown again.'
                    : 'Encrypted in your browser before upload with line breaks preserved. Plaintext is never shown again.'}
                </span>
              </span>
            }
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="password"
                autoComplete="new-password"
                disabled={disabled}
                value={value.passphrase}
                onChange={(e) => onChange({ ...value, passphrase: e.target.value })}
                placeholder="Optional passphrase for encrypted private keys"
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
          </FormField>
        </>
      ) : (
        <FormField
          id={passwordId}
          label={isEdit ? 'New Bastion Password (write-only)' : 'Bastion Password (write-only)'}
          error={error}
          hint={
            <span className="flex items-start gap-1.5">
              <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
              <span>
                {isEdit
                  ? 'Leave blank to keep the current credential. Encrypted in your browser before upload. Plaintext is never shown again.'
                  : 'Encrypted in your browser before upload. Plaintext is never shown again.'}
              </span>
            </span>
          }
        >
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="password"
              autoComplete="new-password"
              required={!isEdit}
              disabled={disabled}
              value={value.password}
              onChange={(e) => onChange({ ...value, password: e.target.value })}
              placeholder={
                isEdit
                  ? 'Leave blank to keep current bastion password'
                  : 'Bastion SSH account password'
              }
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
            />
          )}
        </FormField>
      )}
    </div>
  );
}
