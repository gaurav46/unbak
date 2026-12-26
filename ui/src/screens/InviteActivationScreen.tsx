import { CheckCircle2, Mail } from 'lucide-react';
import { errorMessage } from '../api/client';
import { useAcceptInvitation, useValidateInvitation } from '../api/hooks';
import { TokenPasswordSetupScreen } from '../components/TokenPasswordSetupScreen';
import { useTokenPasswordSetup } from '../components/useTokenPasswordSetup';
import { formatRoleLabel, useSession } from '../context/SessionContext';
import { formatTimestamp } from '../lib/format';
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

  const invite = inviteQuery.data;
  const setup = useTokenPasswordSetup({
    passwordFieldId: 'invite-password',
    confirmPasswordFieldId: 'invite-confirm-password',
    isTokenReady: Boolean(invite),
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

  return (
    <TokenPasswordSetupScreen
      title="Activate your unbak account"
      subtitle="Set your password to join the governance console"
      securityBannerAriaLabel="Activation security status"
      webCryptoAvailable={setup.webCryptoAvailable}
      pqcKeysIsError={setup.pqcKeysIsError}
      pqcKeysError={setup.pqcKeysError}
      pqcKeysIsRetrying={setup.pqcKeysIsRetrying}
      onRetryPqcKeys={setup.retryPqcKeys}
      kemKey={setup.kemKey}
      pqcReadyLabel="Password encrypted with ML-KEM-768 before leaving your browser."
      pqcLoadingLabel="Preparing encrypted account activation…"
      isLoading={inviteQuery.isLoading}
      loadingAriaLabel="Validating invitation"
      loadingMessage="Verifying invitation link…"
      isInvalid={inviteQuery.isError || !invite}
      invalidAriaLabel="Invitation unavailable"
      invalidHeading="Invitation link is no longer valid"
      invalidMessage={errorMessage(
        inviteQuery.error,
        'This invitation may have expired, been revoked, or already been used. Ask your workspace administrator to resend an invite.',
      )}
      formAriaLabel="Activate account"
      summaryCard={
        invite ? (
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
        ) : null
      }
      passwordFieldId="invite-password"
      confirmPasswordFieldId="invite-confirm-password"
      password={setup.password}
      confirmPassword={setup.confirmPassword}
      fieldErrors={setup.fieldErrors}
      submitError={setup.submitError}
      pending={setup.pending}
      canSubmit={setup.canSubmit}
      pendingLabel="Activating account…"
      submitLabel="Activate account & sign in"
      submitIcon={<CheckCircle2 className="h-4 w-4" aria-hidden="true" />}
      onPasswordChange={setup.handlePasswordChange}
      onConfirmPasswordChange={setup.handleConfirmPasswordChange}
      onSubmit={setup.handleSubmit}
      onBackToSignIn={onBackToSignIn}
    />
  );
}
