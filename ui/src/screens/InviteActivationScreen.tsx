import { CircleCheck, Mail } from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  buildSsoAuthorizeUrl,
  formatSsoSignInLabel,
  useAcceptInvitation,
  useOidcStatus,
  useValidateInvitation,
} from '../api/publicAuthHooks';
import {
  TokenPasswordSetupScreen,
  type BackToSignInOptions,
} from '../components/TokenPasswordSetupScreen';
import { useTokenPasswordSetup } from '../components/useTokenPasswordSetup';
import { formatRoleLabel, useSession } from '../context/SessionContext';
import { formatTimestamp } from '../lib/format';
import { isTransientQueryError } from '../lib/queryRetry';
import { useDocumentTitle } from '../lib/useDocumentTitle';

export interface InviteActivationScreenProps {
  token: string;
  onBackToSignIn: (options?: BackToSignInOptions) => void;
  onActivated?: () => void;
}

export function InviteActivationScreen({
  token,
  onBackToSignIn,
  onActivated,
}: InviteActivationScreenProps) {
  useDocumentTitle('Activate account');
  const { activateSession } = useSession();
  const oidcStatusQuery = useOidcStatus();
  const oidcStatus = oidcStatusQuery.data;
  const requireSsoAuth = Boolean(oidcStatus?.enabled && oidcStatus.require_sso_auth);
  const ssoButtonLabel = formatSsoSignInLabel(oidcStatus?.provider_label);
  const inviteQuery = useValidateInvitation(token, !oidcStatusQuery.isLoading && !requireSsoAuth);
  const acceptMutation = useAcceptInvitation();

  const invite = inviteQuery.data;
  const hasTransientQueryError = inviteQuery.isError && isTransientQueryError(inviteQuery.error);

  const setup = useTokenPasswordSetup({
    passwordFieldId: 'invite-password',
    confirmPasswordFieldId: 'invite-confirm-password',
    isTokenReady: Boolean(invite) && !requireSsoAuth,
    hasTransientTokenError: hasTransientQueryError,
    onRefetchToken: () => inviteQuery.refetch(),
    getAadPrefix: () => (invite ? `auth.invite.accept:${invite.invitation_id}` : null),
    onSubmitSealedPassword: async (pqcEncryptedPassword) => {
      const loginResponse = await acceptMutation.mutateAsync({
        token,
        body: { pqc_encrypted_password: pqcEncryptedPassword },
      });
      window.history.replaceState(null, '', '/');
      onActivated?.();
      activateSession(loginResponse);
    },
    fallbackErrorMessage: 'Unable to activate account.',
    resetPendingOnSuccess: false,
  });

  const isTransientError = hasTransientQueryError || setup.isRetryingToken;
  const isInvalid = !isTransientError && (inviteQuery.isError || !invite);

  return (
    <TokenPasswordSetupScreen
      title="Activate your unbak account"
      subtitle={
        requireSsoAuth
          ? 'This workspace requires Single Sign-On (SSO).'
          : 'Set a password to finish accepting your invitation.'
      }
      securityBannerAriaLabel="Activation security status"
      webCryptoAvailable={setup.webCryptoAvailable}
      hideSecurityBanner={requireSsoAuth}
      ssoRequiredNotice={
        requireSsoAuth
          ? {
              ariaLabel: 'Single Sign-On required for account activation',
              heading: 'Single Sign-On required',
              message:
                'Local invitation activation is disabled because this workspace requires SSO authentication. Sign in with your identity provider to access unbak.',
              buttonLabel: ssoButtonLabel,
              onSsoSignIn: () => {
                window.location.assign(buildSsoAuthorizeUrl());
              },
            }
          : undefined
      }
      isLoading={oidcStatusQuery.isLoading || (inviteQuery.isLoading && !setup.isRetryingToken)}
      loadingAriaLabel="Validating invitation"
      loadingMessage="Verifying invitation link…"
      isTransientError={isTransientError}
      transientErrorAriaLabel="Invitation verification temporarily unavailable"
      transientErrorHeading="Unable to verify invitation link"
      transientErrorMessage="We could not reach unbak-server to check your link. Your invitation may still be valid. Try again once the server is available."
      isRetryingValidation={setup.isRetryingToken || inviteQuery.isFetching}
      onRetryValidation={() => void setup.onRetryValidation()}
      isInvalid={isInvalid}
      invalidAriaLabel="Invitation unavailable"
      invalidHeading="Invitation link is no longer valid"
      invalidMessage={errorMessage(
        inviteQuery.error,
        'This invitation may have expired, been revoked, or already been used.',
      )}
      formAriaLabel="Activate account"
      summaryCard={
        invite ? (
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-xs text-slate-700 space-y-2">
            <div className="flex items-center gap-2 font-semibold text-slate-900">
              <Mail className="h-3.5 w-3.5 text-indigo-600 shrink-0" aria-hidden="true" />
              <span>{invite.display_name}</span>
            </div>
            <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
              <div>
                <span className="text-slate-500">Username: </span>
                <span className="font-mono text-slate-900">{invite.username}</span>
              </div>
              <div>
                <span className="text-slate-500">Email: </span>
                <span className="font-mono text-slate-900 break-all">{invite.email}</span>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              <span className="text-slate-500">Roles:</span>
              {invite.roles.map((role) => (
                <span
                  key={role}
                  className="rounded-full bg-indigo-50 border border-indigo-200 px-2 py-0.5 text-[11px] font-medium text-indigo-800"
                >
                  {formatRoleLabel(role)}
                </span>
              ))}
            </div>
            <p className="text-[11px] text-slate-500">
              Expires {formatTimestamp(invite.expires_at)}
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
      pqcNoticeText="Password encrypted with ML-KEM-768 before leaving your browser."
      pqcLoadingText="Preparing encrypted account activation…"
      pqcDetailsId="invite-security-details"
      passwordFieldId="invite-password"
      confirmPasswordFieldId="invite-confirm-password"
      password={setup.password}
      confirmPassword={setup.confirmPassword}
      fieldErrors={setup.fieldErrors}
      submitError={setup.submitError}
      pending={setup.pending}
      canSubmit={setup.canSubmit}
      pendingLabel="Activating…"
      submitLabel="Activate account & sign in"
      submitIcon={<CircleCheck className="h-4 w-4" aria-hidden="true" />}
      onPasswordChange={setup.handlePasswordChange}
      onConfirmPasswordChange={setup.handleConfirmPasswordChange}
      onSubmit={setup.handleSubmit}
      onBackToSignIn={onBackToSignIn}
    />
  );
}
