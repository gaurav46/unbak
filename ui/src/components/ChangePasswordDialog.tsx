import { useId, useRef, useState, type FormEvent, type RefObject } from 'react';
import { AlertTriangle, KeyRound, Loader2, RefreshCw, X } from 'lucide-react';
import { ApiClientError, errorMessage } from '../api/client';
import { useApiTokens } from '../api/hooks';
import { usePqcKeys } from '../api/pqcKeys';
import { useSession } from '../context/SessionContext';
import { isWebCryptoAvailable, shortFingerprint } from '../lib/pqcCommon';
import { ActionButton, Checkbox, OutlinedButton, TextInput } from './FormControls';
import { ModalDialog } from './ModalDialog';
import { SecureContextBanner } from './SecureContextBanner';

export interface ChangePasswordSuccess {
  revokedSessions: number;
  revokedApiTokens: number;
  revokeApiTokensRequested: boolean;
}

export interface ChangePasswordDialogProps {
  open: boolean;
  onClose: () => void;
  onSuccess: (result: ChangePasswordSuccess) => void;
  /** Optional fallback focus target when the dialog is opened from an unmounted menu item. */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

const MIN_PASSWORD_LEN = 8;
const MAX_PASSWORD_LEN = 256;
const OFFLINE_KEY_FETCH_MESSAGE = 'Cannot reach unbak-server to fetch the encryption key.';

export function ChangePasswordDialog({
  open,
  onClose,
  onSuccess,
  returnFocusRef,
}: ChangePasswordDialogProps) {
  if (!open) return null;
  return (
    <ChangePasswordDialogContent
      onClose={onClose}
      onSuccess={onSuccess}
      returnFocusRef={returnFocusRef}
    />
  );
}

function ChangePasswordDialogContent({
  onClose,
  onSuccess,
  returnFocusRef,
}: Omit<ChangePasswordDialogProps, 'open'>) {
  const { user, changePassword } = useSession();
  const pqcKeysQuery = usePqcKeys({ refetchOnWindowFocus: true });
  const apiTokensQuery = useApiTokens();
  const titleId = useId();
  const currentInputRef = useRef<HTMLInputElement | null>(null);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [revokeApiTokens, setRevokeApiTokens] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);

  const webCryptoAvailable = isWebCryptoAvailable();
  const kemKey = pqcKeysQuery.data?.credential_kem;
  const isOffline = pqcKeysQuery.isError;
  const canSubmit = webCryptoAvailable && Boolean(kemKey) && !isOffline && !pending;
  const activeApiTokenCount = apiTokensQuery.data
    ? apiTokensQuery.data.filter((tok) => tok.status === 'active').length
    : undefined;

  const currentError =
    submitted && currentPassword.length === 0 ? 'Enter your current password.' : null;

  let newPasswordError: string | null = null;
  if (newPassword.length > 0 || submitted) {
    if (newPassword.length < MIN_PASSWORD_LEN || newPassword.length > MAX_PASSWORD_LEN) {
      newPasswordError = `New password must be between ${MIN_PASSWORD_LEN} and ${MAX_PASSWORD_LEN} characters.`;
    } else if (currentPassword.length > 0 && newPassword === currentPassword) {
      newPasswordError = 'New password must be different from your current password.';
    }
  }

  let confirmError: string | null = null;
  if (confirmPassword.length > 0 || submitted) {
    if (confirmPassword.length === 0) {
      confirmError = 'Confirm your new password.';
    } else if (confirmPassword !== newPassword) {
      confirmError = 'New password and confirmation do not match.';
    }
  }

  const hasValidationErrors = Boolean(currentError || newPasswordError || confirmError);

  const handleRetryKeys = async () => {
    setRetrying(true);
    try {
      await pqcKeysQuery.refetch();
    } finally {
      setRetrying(false);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitted(true);
    setServerError(null);

    const invalid =
      currentPassword.length === 0 ||
      newPassword.length < MIN_PASSWORD_LEN ||
      newPassword.length > MAX_PASSWORD_LEN ||
      newPassword === currentPassword ||
      confirmPassword !== newPassword;

    if (invalid || !canSubmit) return;

    setPending(true);
    try {
      const response = await changePassword(currentPassword, newPassword, {
        revokeApiTokens,
      });
      setPending(false);
      onSuccess({
        revokedSessions: response.revoked_sessions,
        revokedApiTokens: response.revoked_api_tokens,
        revokeApiTokensRequested: revokeApiTokens,
      });
      onClose();
    } catch (err) {
      setPending(false);
      if (err instanceof ApiClientError && err.status === 401) {
        setServerError('Current password is incorrect. Please try again.');
      } else {
        setServerError(errorMessage(err, 'Failed to update password.'));
      }
      if (
        err instanceof ApiClientError &&
        (err.code === 'SERVER_UNREACHABLE' || err.code === 'NETWORK_ERROR')
      ) {
        void pqcKeysQuery.refetch();
      }
    }
  };

  return (
    <ModalDialog
      open
      onClose={onClose}
      labelledBy={titleId}
      initialFocusRef={currentInputRef}
      returnFocusRef={returnFocusRef}
      preventClose={pending}
      className="w-full max-w-[440px] rounded-2xl border border-slate-200 bg-white shadow-2xl overflow-hidden"
    >
      <div className="px-6 pt-5 pb-4 flex items-start justify-between gap-4 border-b border-slate-100">
        <div className="flex items-start gap-3 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-slate-100 text-slate-700 flex items-center justify-center shrink-0 mt-0.5">
            <KeyRound className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h2 id={titleId} className="text-base font-semibold text-slate-900 leading-snug">
              Change password
            </h2>
            <p className="text-xs text-slate-500 mt-0.5 truncate">
              Update your local password for{' '}
              <span className="font-medium text-slate-700">{user?.username}</span>
            </p>
          </div>
        </div>
        <button
          type="button"
          aria-label="Close modal"
          disabled={pending}
          onClick={onClose}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:text-slate-700 hover:bg-slate-100 transition-colors disabled:opacity-50"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      <form
        noValidate
        onSubmit={(e) => void handleSubmit(e)}
        aria-label="Change password"
        className="px-6 py-5 space-y-4"
      >
        {!webCryptoAvailable ? (
          <SecureContextBanner ariaLabel="Post-quantum transport status" />
        ) : isOffline ? (
          <section
            aria-label="Post-quantum transport status"
            className="flex items-center justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-900"
          >
            <div role="alert" className="flex items-start gap-2 min-w-0">
              <AlertTriangle
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-700"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <div className="font-semibold text-rose-900">Server unreachable</div>
                <div className="text-[11px] text-rose-700">{OFFLINE_KEY_FETCH_MESSAGE}</div>
              </div>
            </div>
            <OutlinedButton
              tone="danger"
              disabled={retrying}
              onClick={() => void handleRetryKeys()}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium"
            >
              <RefreshCw
                className={`h-3 w-3 ${retrying ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>{retrying ? 'Retrying…' : 'Retry'}</span>
            </OutlinedButton>
          </section>
        ) : kemKey ? (
          <section
            aria-label="Post-quantum transport status"
            className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-900"
            title={`${kemKey.key_id} · ${shortFingerprint(kemKey.fingerprint_sha256)}`}
          >
            <KeyRound className="h-3.5 w-3.5 text-emerald-700 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <div>ML-KEM-768 post-quantum encryption active</div>
              <div className="truncate font-mono text-[11px] font-normal opacity-80">
                {`${kemKey.key_id} · ${shortFingerprint(kemKey.fingerprint_sha256)}`}
              </div>
            </div>
          </section>
        ) : (
          <section
            aria-label="Post-quantum transport status"
            className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700"
          >
            <Loader2
              className="h-3.5 w-3.5 animate-spin shrink-0 text-slate-500"
              aria-hidden="true"
            />
            <span>Fetching NIST FIPS 203 public key…</span>
          </section>
        )}

        <div>
          <label
            htmlFor="change-password-current"
            className="block text-xs font-medium text-slate-700 mb-1.5"
          >
            Current password
          </label>
          <TextInput
            ref={currentInputRef}
            id="change-password-current"
            name="current-password"
            type="password"
            autoComplete="current-password"
            placeholder="••••••••••••"
            disabled={pending}
            aria-invalid={currentError ? true : undefined}
            aria-describedby={currentError ? 'change-password-current-error' : undefined}
            value={currentPassword}
            onChange={(e) => {
              setCurrentPassword(e.target.value);
              if (serverError) setServerError(null);
            }}
            className="w-full rounded-lg px-3 py-2 text-sm placeholder:text-slate-400"
          />
          {currentError && (
            <p
              id="change-password-current-error"
              role="alert"
              className="mt-1 text-xs text-rose-700"
            >
              {currentError}
            </p>
          )}
        </div>

        <div>
          <label
            htmlFor="change-password-new"
            className="block text-xs font-medium text-slate-700 mb-1.5"
          >
            New password
          </label>
          <TextInput
            id="change-password-new"
            name="new-password"
            type="password"
            autoComplete="new-password"
            placeholder="••••••••••••"
            disabled={pending}
            aria-invalid={newPasswordError ? true : undefined}
            aria-describedby={
              newPasswordError
                ? 'change-password-new-help change-password-new-error'
                : 'change-password-new-help'
            }
            value={newPassword}
            onChange={(e) => {
              setNewPassword(e.target.value);
              if (serverError) setServerError(null);
            }}
            className="w-full rounded-lg px-3 py-2 text-sm placeholder:text-slate-400"
          />
          <p id="change-password-new-help" className="mt-1.5 text-[11px] text-slate-500">
            8 to 256 characters. Other active browser sessions will be signed out.
          </p>
          {newPasswordError && (
            <p id="change-password-new-error" role="alert" className="mt-1 text-xs text-rose-700">
              {newPasswordError}
            </p>
          )}
        </div>

        <div>
          <label
            htmlFor="change-password-confirm"
            className="block text-xs font-medium text-slate-700 mb-1.5"
          >
            Confirm new password
          </label>
          <TextInput
            id="change-password-confirm"
            name="confirm-new-password"
            type="password"
            autoComplete="new-password"
            placeholder="••••••••••••"
            disabled={pending}
            aria-invalid={confirmError ? true : undefined}
            aria-describedby={confirmError ? 'change-password-confirm-error' : undefined}
            value={confirmPassword}
            onChange={(e) => {
              setConfirmPassword(e.target.value);
              if (serverError) setServerError(null);
            }}
            className="w-full rounded-lg px-3 py-2 text-sm placeholder:text-slate-400"
          />
          {confirmError && (
            <p
              id="change-password-confirm-error"
              role="alert"
              className="mt-1 text-xs text-rose-700"
            >
              {confirmError}
            </p>
          )}
        </div>

        <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
          <div className="flex items-start gap-2.5">
            <Checkbox
              id="change-password-revoke-api-tokens"
              name="revoke-api-tokens"
              checked={revokeApiTokens}
              disabled={pending}
              onChange={(e) => setRevokeApiTokens(e.target.checked)}
              aria-describedby="change-password-revoke-api-tokens-help"
              className="mt-0.5 shrink-0"
            />
            <label htmlFor="change-password-revoke-api-tokens" className="min-w-0 cursor-pointer">
              <span className="block text-xs font-medium text-slate-800">
                Also revoke active personal API tokens
                {activeApiTokenCount !== undefined ? ` (${activeApiTokenCount} active)` : ''}
              </span>
              <p
                id="change-password-revoke-api-tokens-help"
                className="mt-1 text-[11px] leading-relaxed text-slate-500"
              >
                Leave unchecked to keep running workers and automation connected. Check this if you
                suspect account compromise.
              </p>
            </label>
          </div>
        </div>

        {serverError && (
          <div
            role="alert"
            className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
          >
            {serverError}
          </div>
        )}

        <div className="pt-2 flex items-center justify-end gap-2.5">
          <OutlinedButton
            disabled={pending}
            onClick={onClose}
            className="px-4 py-2 rounded-full text-xs font-medium"
          >
            Cancel
          </OutlinedButton>
          <ActionButton
            type="submit"
            tone="primary"
            pending={pending}
            pendingLabel="Updating…"
            disabled={!canSubmit || (submitted && hasValidationErrors)}
            className="px-4 py-2 rounded-full text-xs font-medium shadow-sm"
          >
            Update password
          </ActionButton>
        </div>
      </form>
    </ModalDialog>
  );
}
