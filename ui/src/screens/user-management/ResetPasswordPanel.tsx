import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
  type SubmitEvent,
} from 'react';
import { errorMessage } from '../../api/client';
import type { PqcPublicKeysResponse, UserProfile } from '../../api/types';
import { ActionButton, FormField, OutlinedButton, TextInput } from '../../components/FormControls';
import { LoadingStatus } from '../../components/LiveStatusRegion';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { SecureContextBanner } from '../../components/SecureContextBanner';
import { isWebCryptoAvailable } from '../../lib/pqcCommon';
import { InlineErrorAlert } from './shared';

export interface ResetPasswordPanelProps {
  user: UserProfile;
  pqcKeys: PqcPublicKeysResponse | undefined;
  pqcKeysError: unknown;
  pqcKeysLoading: boolean;
  pqcKeysFetching: boolean;
  onRetryPqcKeys: () => void;
  pending: boolean;
  onSubmit: (newPassword: string) => Promise<void>;
  onCancel: () => void;
}

export function ResetPasswordPanel({
  user,
  pqcKeys,
  pqcKeysError,
  pqcKeysLoading,
  pqcKeysFetching,
  onRetryPqcKeys,
  pending,
  onSubmit,
  onCancel,
}: ResetPasswordPanelProps) {
  const [newPassword, setNewPassword] = useState('');
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const inputRef: RefObject<HTMLInputElement | null> = useRef(null);
  const webCryptoAvailable = isWebCryptoAvailable();
  const isPending = pending || submitting;

  useEffect(() => {
    inputRef.current?.focus();
  }, [user.id]);

  const handleSubmit = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (pending || submittingRef.current) return;
    setError(null);
    if (!webCryptoAvailable) return;
    if (newPassword.length < 8) {
      setPasswordError('Password must be at least 8 characters.');
      inputRef.current?.focus();
      return;
    }
    setPasswordError(null);
    submittingRef.current = true;
    setSubmitting(true);
    try {
      await onSubmit(newPassword);
    } catch (err) {
      setError(errorMessage(err, 'Password reset failed.'));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  };

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <form
      noValidate
      onSubmit={(e) => void handleSubmit(e)}
      onKeyDown={handleKeyDown}
      aria-label={`Reset password for ${user.username}`}
      className="border-t border-slate-200 pt-3 flex flex-wrap items-end gap-3"
    >
      <LoadingStatus
        active={Boolean(webCryptoAvailable && !pqcKeysError && pqcKeysLoading && !pqcKeys)}
        as="p"
        className="w-full text-xs text-slate-600"
      >
        Loading server encryption key…
      </LoadingStatus>
      {!webCryptoAvailable ? (
        <div className="w-full">
          <SecureContextBanner ariaLabel="Post-quantum transport status" />
        </div>
      ) : pqcKeysError ? (
        <div className="w-full">
          <QueryErrorBanner
            error={pqcKeysError}
            title="Unable to load encryption key."
            fallback="Could not fetch the server ML-KEM-768 public key required to encrypt the password reset."
            onRetry={onRetryPqcKeys}
            isRetrying={pqcKeysFetching}
          />
        </div>
      ) : null}
      <FormField
        id={`reset-pw-${user.id}`}
        label={`New password for ${user.username} (encrypted · revokes sessions)`}
        error={passwordError}
        className="flex-1 min-w-[200px]"
      >
        {(controlProps) => (
          <TextInput
            ref={inputRef}
            {...controlProps}
            type="password"
            required
            minLength={8}
            autoComplete="new-password"
            value={newPassword}
            onChange={(e) => {
              setNewPassword(e.target.value);
              if (passwordError) setPasswordError(null);
            }}
            className="mt-1 w-full rounded-lg px-3 py-1.5 text-sm"
          />
        )}
      </FormField>
      <div className="flex items-center gap-2">
        <ActionButton
          type="submit"
          tone="primary"
          pending={isPending}
          pendingLabel="Setting password…"
          disabled={!webCryptoAvailable || !pqcKeys}
        >
          Set password
        </ActionButton>
        <OutlinedButton onClick={onCancel}>Cancel</OutlinedButton>
      </div>
      {error && (
        <div className="w-full">
          <InlineErrorAlert error={error} />
        </div>
      )}
    </form>
  );
}
