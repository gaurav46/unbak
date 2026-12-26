import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import { AlertTriangle, ArrowLeft, CheckCircle2, KeyRound, Loader2, Shield } from 'lucide-react';
import { errorMessage } from '../api/client';
import { useConfirmPasswordReset, useValidatePasswordReset } from '../api/publicAuthHooks';
import {
  ActionButton,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  TextInput,
  focusFieldById,
} from '../components/FormControls';
import { LoadingStatus } from '../components/LiveStatusRegion';
import {
  PqcKeyStatusBanner,
  isServerDisconnectError,
  usePqcKeyStatus,
} from '../components/PqcKeyStatusBanner';
import { ThemeSwitcher } from '../components/ThemeSwitcher';
import { formatTimestamp } from '../lib/format';
import { sealChallengedPassword } from '../lib/pqcChallenge';
import { useDocumentTitle } from '../lib/useDocumentTitle';

export interface PasswordResetScreenProps {
  token: string;
  onBackToSignIn: () => void;
}

export function PasswordResetScreen({ token, onBackToSignIn }: PasswordResetScreenProps) {
  useDocumentTitle('Reset password');
  const resetQuery = useValidatePasswordReset(token);
  const confirmMutation = useConfirmPasswordReset();

  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<{ password?: string; confirmPassword?: string }>(
    {},
  );
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [completedUsername, setCompletedUsername] = useState<string | null>(null);
  const completedHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const invalidHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const wasValidatingRef = useRef(resetQuery.isLoading);

  const pqcStatus = usePqcKeyStatus({ onRecovered: () => setSubmitError(null) });
  const resetInfo = resetQuery.data;
  const isInvalidLink =
    !completedUsername && !resetQuery.isLoading && (resetQuery.isError || !resetInfo);
  const canSubmit =
    pqcStatus.webCryptoAvailable &&
    Boolean(pqcStatus.kemKey) &&
    !pqcStatus.isOffline &&
    Boolean(resetInfo) &&
    !pending;

  useEffect(() => {
    if (completedUsername) {
      completedHeadingRef.current?.focus();
    }
  }, [completedUsername]);

  useEffect(() => {
    if (wasValidatingRef.current && isInvalidLink) {
      invalidHeadingRef.current?.focus();
    }
    wasValidatingRef.current = resetQuery.isLoading;
  }, [isInvalidLink, resetQuery.isLoading]);

  const handleSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!resetInfo) return;

    const nextErrors: { password?: string; confirmPassword?: string } = {};
    if (password.length < 8) {
      nextErrors.password = 'Password must be at least 8 characters.';
    } else if (password.length > 256) {
      nextErrors.password = 'Password must be 256 characters or fewer.';
    }
    if (confirmPassword !== password) {
      nextErrors.confirmPassword = 'Passwords do not match.';
    }
    if (nextErrors.password || nextErrors.confirmPassword) {
      setFieldErrors(nextErrors);
      setSubmitError(null);
      focusFieldById(nextErrors.password ? 'reset-password' : 'reset-confirm-password');
      return;
    }
    if (!canSubmit) return;

    setFieldErrors({});
    setSubmitError(null);
    setPending(true);
    try {
      const pqcEncryptedPassword = await sealChallengedPassword({
        aadPrefix: `auth.password-reset.confirm:${resetInfo.reset_id}`,
        plaintext: password,
      });
      const result = await confirmMutation.mutateAsync({
        token,
        body: { pqc_encrypted_password: pqcEncryptedPassword },
      });
      setCompletedUsername(result.username);
    } catch (err) {
      setSubmitError(errorMessage(err, 'Unable to reset password.'));
      setPending(false);
      if (isServerDisconnectError(err)) {
        await pqcStatus.refetchAfterDisconnect(err);
      }
      return;
    }
    setPending(false);
  };

  return (
    <main className="relative min-h-screen bg-surface flex items-center justify-center px-4 py-16">
      <div className="absolute right-4 top-4">
        <ThemeSwitcher />
      </div>
      <div className="w-full max-w-md space-y-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary-container text-on-primary-container">
            <Shield className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <h1 className="text-[22px] leading-7 font-medium text-slate-900">
              Reset your password
            </h1>
            <p className="text-xs text-slate-600">Governance console</p>
          </div>
        </div>

        {!completedUsername && (
          <PqcKeyStatusBanner
            ariaLabel="Password reset security status"
            webCryptoAvailable={pqcStatus.webCryptoAvailable}
            isError={pqcStatus.isOffline}
            error={pqcStatus.offlineError}
            isRetrying={pqcStatus.isRetrying}
            onRetry={() => void pqcStatus.handleRetry()}
            kemKey={pqcStatus.kemKey}
            readyLabel="New password encrypted with ML-KEM-768 before transmission."
            loadingLabel="Preparing encrypted password reset…"
            showSecurityDetails
            detailsId="reset-security-details"
          />
        )}

        {completedUsername ? (
          <section
            role="status"
            aria-live="polite"
            aria-label="Password reset complete"
            className="rounded-xl border border-emerald-200 bg-white p-6 space-y-4"
          >
            <div className="flex items-start gap-2.5 text-emerald-900">
              <CheckCircle2
                className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700"
                aria-hidden="true"
              />
              <div className="space-y-1">
                <h2
                  ref={completedHeadingRef}
                  tabIndex={-1}
                  className="focus-ring-visible text-sm font-semibold rounded-sm"
                >
                  Password updated
                </h2>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Password reset succeeded for{' '}
                  <span className="font-mono">@{completedUsername}</span>. Existing sessions have
                  been signed out for security.
                </p>
              </div>
            </div>
            <ActionButton
              type="button"
              tone="primary"
              onClick={onBackToSignIn}
              className="w-full rounded-full px-4 py-2 text-sm font-semibold"
            >
              Sign in with new password
            </ActionButton>
          </section>
        ) : resetQuery.isLoading ? (
          <section
            aria-label="Validating password reset link"
            className="rounded-xl border border-outline bg-white p-6"
          >
            <LoadingStatus className="flex items-center gap-3 text-sm text-slate-700">
              <Loader2
                className="h-4 w-4 animate-spin text-indigo-600 shrink-0"
                aria-hidden="true"
              />
              <span>Verifying reset link…</span>
            </LoadingStatus>
          </section>
        ) : resetQuery.isError || !resetInfo ? (
          <section
            role="alert"
            aria-label="Password reset unavailable"
            className="rounded-xl border border-rose-200 bg-white p-6 space-y-4"
          >
            <div className="flex items-start gap-2.5 text-rose-900">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-700" aria-hidden="true" />
              <div className="space-y-1">
                <h2
                  ref={invalidHeadingRef}
                  tabIndex={-1}
                  className="focus-ring-visible text-sm font-semibold rounded-sm"
                >
                  Reset link is no longer valid
                </h2>
                <p className="text-xs text-slate-600 leading-relaxed">
                  {errorMessage(
                    resetQuery.error,
                    'This password reset link may have expired or already been used. Request a new link from the sign-in screen.',
                  )}
                </p>
              </div>
            </div>
            <OutlinedButton
              type="button"
              onClick={onBackToSignIn}
              className="inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-semibold"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Return to sign in</span>
            </OutlinedButton>
          </section>
        ) : (
          <form
            noValidate
            onSubmit={(e) => void handleSubmit(e)}
            aria-label="Confirm password reset"
            className="rounded-xl border border-outline bg-white p-6 space-y-4"
          >
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 space-y-1">
              <div className="text-sm font-semibold text-slate-900">{resetInfo.display_name}</div>
              <div className="font-mono text-xs text-slate-600">@{resetInfo.username}</div>
              <p className="text-[11px] text-slate-600 pt-1">
                Link expires {formatTimestamp(resetInfo.expires_at)}.
              </p>
            </div>

            <FormField
              id="reset-password"
              label="New password"
              hint="Minimum 8 characters."
              error={fieldErrors.password}
            >
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  type="password"
                  autoComplete="new-password"
                  required
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (fieldErrors.password) {
                      setFieldErrors((prev) => ({ ...prev, password: undefined }));
                    }
                  }}
                  className="mt-1 w-full rounded-md px-3 py-2.5 text-sm"
                />
              )}
            </FormField>

            <FormField
              id="reset-confirm-password"
              label="Confirm password"
              error={fieldErrors.confirmPassword}
            >
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  type="password"
                  autoComplete="new-password"
                  required
                  value={confirmPassword}
                  onChange={(e) => {
                    setConfirmPassword(e.target.value);
                    if (fieldErrors.confirmPassword) {
                      setFieldErrors((prev) => ({ ...prev, confirmPassword: undefined }));
                    }
                  }}
                  className="mt-1 w-full rounded-md px-3 py-2.5 text-sm"
                />
              )}
            </FormField>

            <FormErrorSummary error={submitError} />

            <div className="flex flex-col gap-2 pt-1">
              <ActionButton
                type="submit"
                tone="primary"
                pending={pending}
                pendingLabel="Updating password…"
                disabled={!canSubmit}
                icon={<KeyRound className="h-4 w-4" aria-hidden="true" />}
                className="w-full rounded-full px-4 py-2 text-sm font-semibold"
              >
                Update password
              </ActionButton>
              <button
                type="button"
                onClick={onBackToSignIn}
                className="focus-ring-visible self-center rounded-md px-2 py-1 text-xs font-medium text-slate-600 hover:text-slate-900"
              >
                Return to sign in
              </button>
            </div>
          </form>
        )}
      </div>
    </main>
  );
}
