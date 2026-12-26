import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import { AlertTriangle, ArrowLeft, CheckCircle2, Loader2, Mail, Shield } from 'lucide-react';
import { errorMessage } from '../api/client';
import { useAcceptInvitation, useValidateInvitation } from '../api/publicAuthHooks';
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
import { formatRoleLabel, useSession } from '../context/SessionContext';
import { formatTimestamp } from '../lib/format';
import { sealChallengedPassword } from '../lib/pqcChallenge';
import { useDocumentTitle } from '../lib/useDocumentTitle';

export interface InviteActivationScreenProps {
  token: string;
  onBackToSignIn: () => void;
  onActivated?: () => void;
}

export function InviteActivationScreen({
  token,
  onBackToSignIn,
  onActivated,
}: InviteActivationScreenProps) {
  useDocumentTitle('Activate account');
  const { activateSession } = useSession();
  const inviteQuery = useValidateInvitation(token);
  const acceptMutation = useAcceptInvitation();

  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<{ password?: string; confirmPassword?: string }>(
    {},
  );
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const invalidHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const wasValidatingRef = useRef(inviteQuery.isLoading);

  const pqcStatus = usePqcKeyStatus({ onRecovered: () => setSubmitError(null) });
  const invite = inviteQuery.data;
  const isInvalidLink = !inviteQuery.isLoading && (inviteQuery.isError || !invite);
  const canSubmit =
    pqcStatus.webCryptoAvailable &&
    Boolean(pqcStatus.kemKey) &&
    !pqcStatus.isOffline &&
    Boolean(invite) &&
    !pending;

  useEffect(() => {
    if (wasValidatingRef.current && isInvalidLink) {
      invalidHeadingRef.current?.focus();
    }
    wasValidatingRef.current = inviteQuery.isLoading;
  }, [isInvalidLink, inviteQuery.isLoading]);

  const handleSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!invite) return;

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
      focusFieldById(nextErrors.password ? 'invite-password' : 'invite-confirm-password');
      return;
    }
    if (!canSubmit) return;

    setFieldErrors({});
    setSubmitError(null);
    setPending(true);
    try {
      const pqcEncryptedPassword = await sealChallengedPassword({
        aadPrefix: `auth.invite.accept:${invite.invitation_id}`,
        plaintext: password,
      });
      const loginResponse = await acceptMutation.mutateAsync({
        token,
        body: { pqc_encrypted_password: pqcEncryptedPassword },
      });
      window.history.replaceState(null, '', '/');
      onActivated?.();
      activateSession(loginResponse);
    } catch (err) {
      setSubmitError(errorMessage(err, 'Unable to activate account.'));
      setPending(false);
      if (isServerDisconnectError(err)) {
        await pqcStatus.refetchAfterDisconnect(err);
      }
    }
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
              Activate your unbak account
            </h1>
            <p className="text-xs text-slate-600">
              Set your password to join the governance console
            </p>
          </div>
        </div>

        <PqcKeyStatusBanner
          ariaLabel="Activation security status"
          webCryptoAvailable={pqcStatus.webCryptoAvailable}
          isError={pqcStatus.isOffline}
          error={pqcStatus.offlineError}
          isRetrying={pqcStatus.isRetrying}
          onRetry={() => void pqcStatus.handleRetry()}
          kemKey={pqcStatus.kemKey}
          readyLabel="Password encrypted with ML-KEM-768 before leaving your browser."
          loadingLabel="Preparing encrypted account activation…"
          showSecurityDetails
          detailsId="invite-security-details"
        />

        {inviteQuery.isLoading ? (
          <section
            aria-label="Validating invitation"
            className="rounded-xl border border-outline bg-white p-6"
          >
            <LoadingStatus className="flex items-center gap-3 text-sm text-slate-700">
              <Loader2
                className="h-4 w-4 animate-spin text-indigo-600 shrink-0"
                aria-hidden="true"
              />
              <span>Verifying invitation link…</span>
            </LoadingStatus>
          </section>
        ) : inviteQuery.isError || !invite ? (
          <section
            role="alert"
            aria-label="Invitation unavailable"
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
                  Invitation link is no longer valid
                </h2>
                <p className="text-xs text-slate-600 leading-relaxed">
                  {errorMessage(
                    inviteQuery.error,
                    'This invitation may have expired, been revoked, or already been used. Ask your workspace administrator to resend an invite.',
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
            aria-label="Activate account"
            className="rounded-xl border border-outline bg-white p-6 space-y-4"
          >
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-slate-900 truncate">
                    {invite.display_name}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-600">
                    <span className="font-mono">@{invite.username}</span>
                    <span aria-hidden="true">·</span>
                    <span className="inline-flex items-center gap-1 wrap-break-word">
                      <Mail className="h-3 w-3 shrink-0" aria-hidden="true" />
                      {invite.email}
                    </span>
                  </div>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                {invite.roles.map((role) => (
                  <span
                    key={role}
                    className="rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-800"
                  >
                    {formatRoleLabel(role)}
                  </span>
                ))}
              </div>
              <p className="text-[11px] text-slate-600">
                Invitation expires {formatTimestamp(invite.expires_at)}.
              </p>
            </div>

            <FormField
              id="invite-password"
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
              id="invite-confirm-password"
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
                pendingLabel="Activating account…"
                disabled={!canSubmit}
                icon={<CheckCircle2 className="h-4 w-4" aria-hidden="true" />}
                className="w-full rounded-full px-4 py-2 text-sm font-semibold"
              >
                Activate account & sign in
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
