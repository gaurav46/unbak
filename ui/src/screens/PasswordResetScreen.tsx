import { useEffect, useRef, useState } from 'react';
import { CircleCheck, KeyRound } from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  buildSsoAuthorizeUrl,
  formatSsoSignInLabel,
  useConfirmPasswordReset,
  useOidcStatus,
  useValidatePasswordReset,
} from '../api/publicAuthHooks';
import { ActionButton, Heading } from '../components/FormControls';
import {
  TokenPasswordSetupScreen,
  type BackToSignInOptions,
} from '../components/TokenPasswordSetupScreen';
import { useTokenPasswordSetup } from '../components/useTokenPasswordSetup';
import { formatTimestamp } from '../lib/format';
import { isTransientQueryError } from '../lib/queryRetry';
import { useDocumentTitle } from '../lib/useDocumentTitle';

export interface PasswordResetScreenProps {
  token: string;
  onBackToSignIn: (options?: BackToSignInOptions) => void;
}

export function PasswordResetScreen({ token, onBackToSignIn }: PasswordResetScreenProps) {
  useDocumentTitle('Reset password');
  const oidcStatusQuery = useOidcStatus();
  const oidcStatus = oidcStatusQuery.data;
  const requireSsoAuth = Boolean(oidcStatus?.enabled && oidcStatus.require_sso_auth);
  const ssoButtonLabel = formatSsoSignInLabel(oidcStatus?.provider_label);
  const resetQuery = useValidatePasswordReset(token, !oidcStatusQuery.isLoading && !requireSsoAuth);
  const confirmMutation = useConfirmPasswordReset();

  const [completedUsername, setCompletedUsername] = useState<string | null>(null);
  const completedHeadingRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    if (completedUsername) {
      completedHeadingRef.current?.focus();
    }
  }, [completedUsername]);

  const resetInfo = resetQuery.data;
  const hasTransientQueryError = resetQuery.isError && isTransientQueryError(resetQuery.error);

  const setup = useTokenPasswordSetup({
    passwordFieldId: 'reset-password',
    confirmPasswordFieldId: 'reset-confirm-password',
    isTokenReady: Boolean(resetInfo) && !requireSsoAuth,
    hasTransientTokenError: hasTransientQueryError,
    onRefetchToken: () => resetQuery.refetch(),
    getAadPrefix: () => (resetInfo ? `auth.password-reset.confirm:${resetInfo.reset_id}` : null),
    onSubmitSealedPassword: async (pqcEncryptedPassword) => {
      const result = await confirmMutation.mutateAsync({
        token,
        body: { pqc_encrypted_password: pqcEncryptedPassword },
      });
      setCompletedUsername(result.username);
    },
    fallbackErrorMessage: 'Unable to reset password.',
    resetPendingOnSuccess: true,
  });

  const isTransientError = hasTransientQueryError || setup.isRetryingToken;
  const isInvalid = !isTransientError && (resetQuery.isError || !resetInfo);

  return (
    <TokenPasswordSetupScreen
      title="Reset your password"
      subtitle={
        requireSsoAuth
          ? 'This workspace requires Single Sign-On (SSO).'
          : 'Choose a new password for your unbak account.'
      }
      securityBannerAriaLabel="Password reset security status"
      webCryptoAvailable={setup.webCryptoAvailable}
      hideSecurityBanner={Boolean(completedUsername) || requireSsoAuth}
      ssoRequiredNotice={
        requireSsoAuth
          ? {
              ariaLabel: 'Single Sign-On required for password recovery',
              heading: 'Single Sign-On required',
              message:
                'Local password reset is disabled because this workspace requires SSO authentication. Sign in with your identity provider or manage your password there.',
              buttonLabel: ssoButtonLabel,
              onSsoSignIn: () => {
                window.location.assign(buildSsoAuthorizeUrl());
              },
            }
          : undefined
      }
      completionCard={
        completedUsername ? (
          <section
            aria-label="Password reset complete"
            className="rounded-xl border border-emerald-200 bg-white p-6 space-y-4"
          >
            <div
              role="status"
              aria-live="polite"
              className="flex items-start gap-2.5 text-emerald-900"
            >
              <CircleCheck
                className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700"
                aria-hidden="true"
              />
              <div className="space-y-1">
                <Heading
                  level="card"
                  ref={completedHeadingRef}
                  tabIndex={-1}
                  className="focus-ring-visible rounded-sm"
                >
                  Password updated
                </Heading>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Password reset succeeded for{' '}
                  <span className="font-mono">@{completedUsername}</span>. Existing sessions have
                  been revoked.
                </p>
              </div>
            </div>
            <ActionButton
              type="button"
              tone="primary"
              onClick={() => onBackToSignIn()}
              size="lg"
              className="w-full"
            >
              Sign in with new password
            </ActionButton>
          </section>
        ) : undefined
      }
      isLoading={oidcStatusQuery.isLoading || (resetQuery.isLoading && !setup.isRetryingToken)}
      loadingAriaLabel="Validating password reset link"
      loadingMessage="Verifying reset link…"
      isTransientError={isTransientError}
      transientErrorAriaLabel="Password reset verification temporarily unavailable"
      transientErrorHeading="Unable to verify reset link"
      transientErrorMessage="We could not reach unbak-server to check your link. Your password reset link may still be valid. Try again once the server is available."
      isRetryingValidation={setup.isRetryingToken || resetQuery.isFetching}
      onRetryValidation={() => void setup.onRetryValidation()}
      isInvalid={isInvalid}
      invalidAriaLabel="Password reset unavailable"
      invalidHeading="Reset link is no longer valid"
      invalidMessage={errorMessage(
        resetQuery.error,
        'This password reset link may have expired or already been used.',
      )}
      formAriaLabel="Confirm password reset"
      summaryCard={
        resetInfo ? (
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-xs text-slate-700 space-y-1.5">
            <div className="font-semibold text-slate-900">{resetInfo.display_name}</div>
            <div>
              <span className="text-slate-500">Username: </span>
              <span className="font-mono text-slate-900">{resetInfo.username}</span>
            </div>
            <p className="text-[11px] text-slate-500">
              Expires {formatTimestamp(resetInfo.expires_at)}
            </p>
          </div>
        ) : null
      }
      hasKemKey={setup.hasKemKey}
      kemKey={setup.kemKey}
      isOffline={setup.isOffline}
      isRetrying={setup.isRetrying}
      offlineError={setup.offlineError}
      onRetryPqcKeys={() => void setup.onRetryPqcKeys()}
      pqcNoticeText="New password encrypted with ML-KEM-768 before transmission."
      pqcLoadingText="Preparing encrypted password reset…"
      pqcDetailsId="reset-security-details"
      passwordFieldId="reset-password"
      confirmPasswordFieldId="reset-confirm-password"
      password={setup.password}
      confirmPassword={setup.confirmPassword}
      fieldErrors={setup.fieldErrors}
      submitError={setup.submitError}
      pending={setup.pending}
      canSubmit={setup.canSubmit}
      pendingLabel="Updating password…"
      submitLabel="Update password"
      submitIcon={<KeyRound className="h-4 w-4" aria-hidden="true" />}
      onPasswordChange={setup.handlePasswordChange}
      onConfirmPasswordChange={setup.handleConfirmPasswordChange}
      onSubmit={setup.handleSubmit}
      onBackToSignIn={onBackToSignIn}
    />
  );
}
