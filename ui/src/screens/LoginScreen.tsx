import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type SubmitEvent,
} from 'react';
import {
  ArrowLeft,
  CircleCheck,
  KeyRound,
  LoaderCircle,
  LogIn,
  Mail,
  Shield,
  TriangleExclamationPoint,
  UserPlus,
} from 'lucide-react';
import { buildApiUrl, errorMessage } from '../api/client';
import {
  useOidcStatus,
  usePasswordResetStatus,
  useRequestPasswordReset,
  useSignup,
  useSignupStatus,
} from '../api/publicAuthHooks';
import {
  ActionButton,
  FormErrorSummary,
  FormField,
  TextInput,
  focusFieldById,
  Heading,
} from '../components/FormControls';
import { LiveStatusRegion } from '../components/LiveStatusRegion';
import {
  PqcKeyStatusBanner,
  isServerDisconnectError,
  usePqcKeyStatus,
} from '../components/PqcKeyStatusBanner';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import { ThemeSwitcher } from '../components/ThemeSwitcher';
import { useSession } from '../context/SessionContext';
import { getUserPolicyDraftSummary, subscribePolicyDrafts } from '../lib/policyDraftStorage';
import { serializeRoute, type AppRoute } from '../lib/router';
import { getScreenMeta } from '../lib/screenMeta';
import { useDocumentTitle } from '../lib/useDocumentTitle';
import { MOCK_LOGIN_HINT } from '../mocks/loginHint';
import { validateEmailAddress, validateUsername } from './user-management/rbacValidation';

type ResetFeedback = { kind: 'accepted'; message: string } | { kind: 'rejected'; message: string };

interface SignupFieldErrors {
  displayName?: string;
  email?: string;
  username?: string;
  password?: string;
  confirmPassword?: string;
}

function deriveUsernameFromEmail(email: string): string {
  const local = email.split('@')[0]?.trim().toLowerCase() ?? '';
  return local.replace(/[^a-z0-9._-]/g, '').slice(0, 64);
}

export interface LoginScreenProps {
  /** Preserved destination route to return to when the expired user signs back in. */
  preservedRoute?: AppRoute | null;
  /** Moves keyboard focus to the Sign in heading after programmatic navigation from a public auth route. */
  focusHeadingOnMount?: boolean;
}

export function LoginScreen({
  preservedRoute = null,
  focusHeadingOnMount = false,
}: LoginScreenProps) {
  const {
    login,
    activateSession,
    sessionEndedReason,
    sessionEndKind,
    lastSignedInUserId,
    lastSignedInUsername,
  } = useSession();
  const isInvoluntaryExpiry = sessionEndKind === 'involuntary' && sessionEndedReason !== null;
  const expiredUsername = isInvoluntaryExpiry ? (lastSignedInUsername ?? '') : '';
  const [username, setUsername] = useState(expiredUsername);
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<{ username?: string; password?: string }>({});
  const [error, setError] = useState<string | null>(null);
  const [forgotPasswordOpen, setForgotPasswordOpen] = useState(false);
  const [signupOpen, setSignupOpen] = useState(false);
  const [resetIdentifier, setResetIdentifier] = useState('');
  const [resetFieldError, setResetFieldError] = useState<string | undefined>(undefined);
  const [resetSubmitError, setResetSubmitError] = useState<string | null>(null);
  const [resetFeedback, setResetFeedback] = useState<ResetFeedback | null>(null);

  const [signupDisplayName, setSignupDisplayName] = useState('');
  const [signupEmail, setSignupEmail] = useState('');
  const [signupUsername, setSignupUsername] = useState('');
  const [signupUsernameTouched, setSignupUsernameTouched] = useState(false);
  const [signupPassword, setSignupPassword] = useState('');
  const [signupConfirmPassword, setSignupConfirmPassword] = useState('');
  const [signupFieldErrors, setSignupFieldErrors] = useState<SignupFieldErrors>({});
  const [signupSubmitError, setSignupSubmitError] = useState<string | null>(null);
  const [signupPending, setSignupPending] = useState(false);

  const mainRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const usernameInputRef = useRef<HTMLInputElement | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  const signupDisplayNameRef = useRef<HTMLInputElement | null>(null);
  const createAccountButtonRef = useRef<HTMLButtonElement | null>(null);
  const resetHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const forgotPasswordButtonRef = useRef<HTMLButtonElement | null>(null);
  const prevForgotPasswordOpenRef = useRef(forgotPasswordOpen);
  const prevSignupOpenRef = useRef(signupOpen);
  const wasPqcOfflineRef = useRef(false);

  const oidcStatusQuery = useOidcStatus();
  const signupStatusQuery = useSignupStatus();
  const pqcStatus = usePqcKeyStatus({
    onRecovered: () => {
      setError(null);
      setSignupSubmitError(null);
      if (wasPqcOfflineRef.current) {
        wasPqcOfflineRef.current = false;
        void oidcStatusQuery.refetch();
        void signupStatusQuery.refetch();
      }
    },
  });
  const signupMutation = useSignup();
  const resetStatusQuery = usePasswordResetStatus(forgotPasswordOpen);
  const requestPasswordReset = useRequestPasswordReset();

  useEffect(() => {
    if (pqcStatus.isOffline) {
      wasPqcOfflineRef.current = true;
    }
  }, [pqcStatus.isOffline]);

  const oidcStatus = oidcStatusQuery.data;
  const oidcEnabled = oidcStatus?.enabled ?? false;
  const requireSsoAuth = Boolean(oidcEnabled && oidcStatus?.require_sso_auth);
  const isSignupView = signupOpen && !requireSsoAuth;
  const signupEnabled = !requireSsoAuth && signupStatusQuery.data?.enabled === true;

  const documentTitle =
    forgotPasswordOpen && !requireSsoAuth
      ? 'Reset password'
      : isSignupView
        ? 'Create account'
        : 'Sign in';
  useDocumentTitle(documentTitle);
  const ssoProviderLabel = oidcStatus?.provider_label?.trim() || null;
  const ssoButtonLabel = ssoProviderLabel
    ? `Sign in with SSO (${ssoProviderLabel})`
    : 'Sign in with SSO';

  const authStatusError = oidcStatusQuery.isError
    ? oidcStatusQuery.error
    : signupStatusQuery.isError
      ? signupStatusQuery.error
      : null;
  const showAuthStatusErrorBanner =
    !pqcStatus.isOffline && (oidcStatusQuery.isError || signupStatusQuery.isError);
  const authStatusErrorTitle =
    oidcStatusQuery.isError && signupStatusQuery.isError
      ? 'Unable to check sign-in options'
      : oidcStatusQuery.isError
        ? 'Unable to check SSO sign-in availability'
        : 'Unable to check account registration availability';
  const isRetryingAuthStatus =
    (oidcStatusQuery.isError && oidcStatusQuery.isFetching) ||
    (signupStatusQuery.isError && signupStatusQuery.isFetching);

  const handleRetryAuthStatus = () => {
    if (oidcStatusQuery.isError) {
      void oidcStatusQuery.refetch();
    }
    if (signupStatusQuery.isError) {
      void signupStatusQuery.refetch();
    }
  };

  const preservedScreen = preservedRoute?.screen ?? null;

  const handleSsoSignIn = () => {
    const preservedPath =
      isInvoluntaryExpiry && preservedRoute
        ? serializeRoute(preservedRoute)
        : window.location.pathname !== '/' && !window.location.pathname.startsWith('/auth/')
          ? `${window.location.pathname}${window.location.search}`
          : undefined;
    const authorizeUrl = buildApiUrl(
      '/auth/oidc/authorize',
      undefined,
      preservedPath ? { return_to: preservedPath } : undefined,
    );
    window.location.assign(authorizeUrl);
  };

  const getDraftSnapshot = useCallback(
    () => (isInvoluntaryExpiry ? getUserPolicyDraftSummary(lastSignedInUserId) : ''),
    [isInvoluntaryExpiry, lastSignedInUserId],
  );
  const preservedDraftSummary = useSyncExternalStore(
    subscribePolicyDrafts,
    getDraftSnapshot,
    () => '',
  );
  const preservedScreenLabel =
    isInvoluntaryExpiry && preservedScreen ? getScreenMeta(preservedScreen).label : null;
  const preservedDraftName = preservedDraftSummary.startsWith('named:')
    ? preservedDraftSummary.slice('named:'.length)
    : null;
  const hasPreservedDrafts = preservedDraftSummary.length > 0;

  useEffect(() => {
    if (expiredUsername) {
      passwordInputRef.current?.focus();
    } else if (focusHeadingOnMount) {
      headingRef.current?.focus();
    }
  }, [expiredUsername, focusHeadingOnMount]);

  useEffect(() => {
    const wasOpen = prevForgotPasswordOpenRef.current;
    prevForgotPasswordOpenRef.current = forgotPasswordOpen;
    if (!wasOpen && forgotPasswordOpen) {
      resetHeadingRef.current?.focus();
    } else if (wasOpen && !forgotPasswordOpen) {
      forgotPasswordButtonRef.current?.focus();
    }
  }, [forgotPasswordOpen]);

  useEffect(() => {
    const wasOpen = prevSignupOpenRef.current;
    prevSignupOpenRef.current = signupOpen;
    if (!wasOpen && signupOpen) {
      signupDisplayNameRef.current?.focus();
    } else if (wasOpen && !signupOpen) {
      createAccountButtonRef.current?.focus();
    }
  }, [signupOpen]);

  const canSubmit =
    pqcStatus.webCryptoAvailable && Boolean(pqcStatus.kemKey) && !pqcStatus.isOffline;

  const handleSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextFieldErrors: { username?: string; password?: string } = {};
    if (!username.trim()) {
      nextFieldErrors.username = 'Username is required.';
    }
    if (!password) {
      nextFieldErrors.password = 'Password is required.';
    }
    if (nextFieldErrors.username || nextFieldErrors.password) {
      setFieldErrors(nextFieldErrors);
      setError(null);
      focusFieldById(nextFieldErrors.username ? 'login-username' : 'login-password');
      return;
    }
    if (!canSubmit) return;
    setFieldErrors({});
    setPending(true);
    setError(null);
    try {
      await login(username.trim(), password);
    } catch (err) {
      setError(errorMessage(err, 'Sign-in failed.'));
      setPending(false);
      if (isServerDisconnectError(err)) {
        await pqcStatus.refetchAfterDisconnect(err);
      }
    }
  };

  const handleSignupSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedName = signupDisplayName.trim();
    const trimmedEmail = signupEmail.trim();
    const trimmedUser = signupUsername.trim();
    const nextErrors: SignupFieldErrors = {};

    if (!trimmedName) {
      nextErrors.displayName = 'Full name is required.';
    } else if (trimmedName.length > 128) {
      nextErrors.displayName = 'Full name must be at most 128 characters.';
    }
    const emailErr = validateEmailAddress(trimmedEmail, { required: true });
    if (emailErr) {
      nextErrors.email = emailErr;
    }
    const userErr = validateUsername(trimmedUser);
    if (userErr) {
      nextErrors.username = userErr;
    }
    if (!signupPassword) {
      nextErrors.password = 'Password is required.';
    } else if (signupPassword.length < 8 || signupPassword.length > 256) {
      nextErrors.password = 'Password must be between 8 and 256 characters.';
    }
    if (!signupConfirmPassword) {
      nextErrors.confirmPassword = 'Confirm your password.';
    } else if (signupPassword !== signupConfirmPassword) {
      nextErrors.confirmPassword = 'Passwords do not match.';
    }

    if (Object.keys(nextErrors).length > 0) {
      setSignupFieldErrors(nextErrors);
      setSignupSubmitError(null);
      if (nextErrors.displayName) focusFieldById('signup-display-name');
      else if (nextErrors.email) focusFieldById('signup-email');
      else if (nextErrors.username) focusFieldById('signup-username');
      else if (nextErrors.password) focusFieldById('signup-password');
      else if (nextErrors.confirmPassword) focusFieldById('signup-confirm-password');
      return;
    }
    if (!canSubmit) return;

    setSignupFieldErrors({});
    setSignupSubmitError(null);
    setSignupPending(true);
    try {
      const { sealChallengedPassword } = await import('../lib/pqcChallenge');
      const pqcEncryptedPassword = await sealChallengedPassword({
        aadPrefix: `auth.signup:${trimmedUser}`,
        plaintext: signupPassword,
      });
      const response = await signupMutation.mutateAsync({
        display_name: trimmedName,
        email: trimmedEmail,
        username: trimmedUser,
        pqc_encrypted_password: pqcEncryptedPassword,
      });
      activateSession(response);
    } catch (err) {
      setSignupSubmitError(errorMessage(err, 'Account registration failed.'));
      setSignupPending(false);
      if (isServerDisconnectError(err)) {
        await pqcStatus.refetchAfterDisconnect(err);
      }
    }
  };

  const handlePasswordResetSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = resetIdentifier.trim();
    if (!trimmed) {
      setResetFieldError('Enter your username or email address.');
      setResetSubmitError(null);
      focusFieldById('forgot-password-identifier');
      return;
    }
    setResetFieldError(undefined);
    setResetSubmitError(null);
    setResetFeedback(null);
    try {
      const resp = await requestPasswordReset.mutateAsync({ identifier: trimmed });
      const fallbackMessage = resp.accepted
        ? 'If an active account matches, a password reset link has been sent.'
        : 'Workspace SMTP relay is not configured. Contact a workspace administrator to reset your password in Users & Access.';
      setResetFeedback({
        kind: resp.accepted ? 'accepted' : 'rejected',
        message: resp.message || fallbackMessage,
      });
    } catch (err) {
      setResetSubmitError(errorMessage(err, 'Unable to submit password reset request.'));
    }
  };

  return (
    <main
      id="main-content"
      ref={mainRef}
      tabIndex={-1}
      className="focus-ring-visible relative min-h-screen bg-surface flex items-center justify-center px-4 py-16"
    >
      <div className="absolute right-4 top-4">
        <ThemeSwitcher />
      </div>
      <div className={`w-full space-y-4 ${isSignupView ? 'max-w-md' : 'max-w-sm'}`}>
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary-container text-on-primary-container">
            <Shield className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <Heading
              as="h1"
              level="page"
              ref={headingRef}
              tabIndex={-1}
              className="focus-ring-visible rounded-sm"
            >
              {isSignupView ? 'Create your unbak account' : 'Sign in to unbak'}
            </Heading>
            <p className="text-xs text-slate-500">Governance console</p>
          </div>
        </div>

        <PqcKeyStatusBanner
          ariaLabel={isSignupView ? 'Registration security status' : 'Sign-in security status'}
          webCryptoAvailable={pqcStatus.webCryptoAvailable}
          isError={pqcStatus.isOffline}
          error={pqcStatus.offlineError}
          isRetrying={pqcStatus.isRetrying}
          onRetry={() => void pqcStatus.handleRetry()}
          kemKey={pqcStatus.kemKey}
          readyLabel={isSignupView ? 'Encrypted registration active' : 'Encrypted sign-in active'}
          loadingLabel={
            isSignupView ? 'Preparing encrypted registration…' : 'Preparing encrypted sign-in…'
          }
          showSecurityDetails
          detailsId="login-security-details"
          hideWhenReady={requireSsoAuth}
          retryReturnFocusRef={
            isSignupView
              ? signupDisplayNameRef
              : expiredUsername
                ? passwordInputRef
                : usernameInputRef
          }
          retryFallbackRef={mainRef}
        />

        {showAuthStatusErrorBanner && (
          <QueryErrorBanner
            error={authStatusError}
            title={authStatusErrorTitle}
            fallback="Cannot reach unbak-server to verify workspace sign-in options."
            onRetry={handleRetryAuthStatus}
            isRetrying={isRetryingAuthStatus}
            returnFocusRef={headingRef}
            compact
          />
        )}

        <LiveStatusRegion
          tone="warning"
          icon={
            <TriangleExclamationPoint
              className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
              aria-hidden="true"
            />
          }
          message={
            sessionEndedReason && !isSignupView
              ? [
                  `Session expired. ${sessionEndedReason}`,
                  preservedScreenLabel
                    ? `${
                        expiredUsername
                          ? `Sign in as ${expiredUsername} to return to ${preservedScreenLabel}.`
                          : `Sign in with the same account to return to ${preservedScreenLabel}.`
                      } ${
                        preservedDraftName
                          ? `Your unsaved draft for ${preservedDraftName} is preserved in this tab.`
                          : hasPreservedDrafts
                            ? 'Your unsaved policy drafts are preserved in this tab.'
                            : 'Any unsaved policy drafts stay saved when signing back in with the same account.'
                      }`
                    : null,
                ]
                  .filter(Boolean)
                  .join(' ')
              : null
          }
          className="p-3.5 text-xs font-semibold leading-relaxed text-amber-950"
        />

        {forgotPasswordOpen && !requireSsoAuth ? (
          <section
            aria-label="Reset password"
            className="rounded-xl border border-outline bg-white p-6 space-y-4"
          >
            <div className="space-y-1">
              <Heading
                level="section"
                ref={resetHeadingRef}
                tabIndex={-1}
                className="focus-ring-visible"
              >
                Reset your password
              </Heading>
              <p className="text-xs text-slate-600">
                Request a one-time password reset link sent via your workspace SMTP relay.
              </p>
            </div>

            <LiveStatusRegion
              tone={resetStatusQuery.isLoading ? 'neutral' : 'warning'}
              icon={
                resetStatusQuery.isLoading ? (
                  <LoaderCircle
                    className="h-4 w-4 animate-spin text-indigo-600 shrink-0"
                    aria-hidden="true"
                  />
                ) : null
              }
              message={
                resetStatusQuery.isLoading
                  ? 'Checking workspace email configuration…'
                  : resetStatusQuery.data && !resetStatusQuery.data.smtp_configured
                    ? 'Self-service email reset is not enabled'
                    : null
              }
              className={
                resetStatusQuery.isLoading
                  ? 'border-0 bg-transparent px-0 py-2 text-xs font-normal text-slate-600'
                  : 'rounded-lg p-3.5 text-xs font-semibold text-amber-950'
              }
            >
              {!resetStatusQuery.isLoading &&
                resetStatusQuery.data &&
                !resetStatusQuery.data.smtp_configured && (
                  <p className="font-normal leading-relaxed text-amber-900">
                    Workspace SMTP delivery is not configured yet. Ask a workspace administrator to
                    reset your password from{' '}
                    <span className="font-semibold">Users &amp; Access</span>.
                  </p>
                )}
            </LiveStatusRegion>

            {resetStatusQuery.isLoading ? null : resetStatusQuery.isError ? (
              <QueryErrorBanner
                error={resetStatusQuery.error}
                title="Unable to check password reset availability"
                fallback="Cannot reach unbak-server to verify workspace email configuration."
                onRetry={() => void resetStatusQuery.refetch()}
                isRetrying={resetStatusQuery.isFetching}
                returnFocusRef={resetHeadingRef}
                compact
              />
            ) : resetStatusQuery.data && !resetStatusQuery.data.smtp_configured ? null : (
              <form
                noValidate
                onSubmit={(e) => void handlePasswordResetSubmit(e)}
                aria-label="Request password reset"
                className="space-y-4"
              >
                <FormField
                  id="forgot-password-identifier"
                  label="Username or email"
                  error={resetFieldError}
                >
                  {(controlProps) => (
                    <TextInput
                      {...controlProps}
                      type="text"
                      autoComplete="username"
                      required
                      placeholder="username or name@company.com"
                      value={resetIdentifier}
                      onChange={(e) => {
                        setResetIdentifier(e.target.value);
                        if (resetFieldError) setResetFieldError(undefined);
                      }}
                      className="mt-1 w-full rounded-md px-3 py-2.5 text-sm"
                    />
                  )}
                </FormField>

                <FormErrorSummary error={resetSubmitError} />

                <LiveStatusRegion
                  tone="success"
                  icon={
                    <CircleCheck
                      className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700"
                      aria-hidden="true"
                    />
                  }
                  message={resetFeedback?.kind === 'accepted' ? resetFeedback.message : null}
                  className="rounded-lg p-3 text-xs font-normal"
                />

                {resetFeedback?.kind === 'rejected' && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900"
                  >
                    <TriangleExclamationPoint
                      className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
                      aria-hidden="true"
                    />
                    <span>{resetFeedback.message}</span>
                  </div>
                )}

                <ActionButton
                  type="submit"
                  tone="primary"
                  pending={requestPasswordReset.isPending}
                  pendingLabel="Sending reset link…"
                  icon={<Mail className="h-4 w-4" aria-hidden="true" />}
                  size="lg"
                  className="w-full"
                >
                  Send reset link
                </ActionButton>
              </form>
            )}

            <button
              type="button"
              onClick={() => {
                setForgotPasswordOpen(false);
                setResetFieldError(undefined);
                setResetSubmitError(null);
                setResetFeedback(null);
              }}
              className="focus-ring-visible inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium text-indigo-700 hover:text-indigo-900"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Back to sign in</span>
            </button>
          </section>
        ) : isSignupView ? (
          <form
            noValidate
            onSubmit={(e) => void handleSignupSubmit(e)}
            aria-label="Create account"
            className="rounded-xl border border-slate-200 bg-white p-6 space-y-4"
          >
            <FormField
              id="signup-display-name"
              label="Full name"
              error={signupFieldErrors.displayName}
            >
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  ref={signupDisplayNameRef}
                  type="text"
                  autoComplete="name"
                  required
                  placeholder="Maya Lin"
                  value={signupDisplayName}
                  onChange={(e) => {
                    setSignupDisplayName(e.target.value);
                    if (signupFieldErrors.displayName) {
                      setSignupFieldErrors((prev) => ({ ...prev, displayName: undefined }));
                    }
                  }}
                  className="mt-1 w-full rounded-md px-3 py-2.5 text-sm"
                />
              )}
            </FormField>

            <FormField
              id="signup-email"
              label="Work email"
              hint="Allowed corporate domains only"
              error={signupFieldErrors.email}
            >
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  type="email"
                  autoComplete="email"
                  required
                  placeholder="maya.lin@acme.com"
                  value={signupEmail}
                  onChange={(e) => {
                    const nextEmail = e.target.value;
                    setSignupEmail(nextEmail);
                    if (!signupUsernameTouched) {
                      setSignupUsername(deriveUsernameFromEmail(nextEmail));
                    }
                    if (signupFieldErrors.email) {
                      setSignupFieldErrors((prev) => ({ ...prev, email: undefined }));
                    }
                  }}
                  className="mt-1 w-full rounded-md px-3 py-2.5 text-sm"
                />
              )}
            </FormField>

            <FormField id="signup-username" label="Username" error={signupFieldErrors.username}>
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  type="text"
                  autoComplete="username"
                  required
                  placeholder="maya.lin"
                  value={signupUsername}
                  onChange={(e) => {
                    setSignupUsername(e.target.value);
                    setSignupUsernameTouched(true);
                    if (signupFieldErrors.username) {
                      setSignupFieldErrors((prev) => ({ ...prev, username: undefined }));
                    }
                  }}
                  className="mt-1 w-full rounded-md px-3 py-2.5 font-mono text-sm"
                />
              )}
            </FormField>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <FormField id="signup-password" label="Password" error={signupFieldErrors.password}>
                {(controlProps) => (
                  <TextInput
                    {...controlProps}
                    type="password"
                    autoComplete="new-password"
                    required
                    value={signupPassword}
                    onChange={(e) => {
                      setSignupPassword(e.target.value);
                      if (signupFieldErrors.password) {
                        setSignupFieldErrors((prev) => ({ ...prev, password: undefined }));
                      }
                    }}
                    className="mt-1 w-full rounded-md px-3 py-2.5 text-sm"
                  />
                )}
              </FormField>

              <FormField
                id="signup-confirm-password"
                label="Confirm password"
                error={signupFieldErrors.confirmPassword}
              >
                {(controlProps) => (
                  <TextInput
                    {...controlProps}
                    type="password"
                    autoComplete="new-password"
                    required
                    value={signupConfirmPassword}
                    onChange={(e) => {
                      setSignupConfirmPassword(e.target.value);
                      if (signupFieldErrors.confirmPassword) {
                        setSignupFieldErrors((prev) => ({ ...prev, confirmPassword: undefined }));
                      }
                    }}
                    className="mt-1 w-full rounded-md px-3 py-2.5 text-sm"
                  />
                )}
              </FormField>
            </div>

            <FormErrorSummary error={signupSubmitError} />

            <ActionButton
              type="submit"
              tone="primary"
              pending={signupPending}
              pendingLabel="Creating account…"
              disabled={!canSubmit}
              icon={<UserPlus className="h-4 w-4" aria-hidden="true" />}
              size="lg"
              className="w-full"
            >
              Create account &amp; sign in
            </ActionButton>

            <div className="flex justify-center pt-1">
              <button
                type="button"
                onClick={() => {
                  setSignupOpen(false);
                  setSignupFieldErrors({});
                  setSignupSubmitError(null);
                }}
                className="focus-ring-visible inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-indigo-700 hover:underline"
              >
                <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Back to sign in</span>
              </button>
            </div>
          </form>
        ) : (
          <div className="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
            {oidcEnabled && (
              <div className="space-y-2">
                <ActionButton
                  type="button"
                  tone="primary"
                  onClick={handleSsoSignIn}
                  icon={<KeyRound className="h-4 w-4" aria-hidden="true" />}
                  size="lg"
                  className="w-full"
                >
                  {ssoButtonLabel}
                </ActionButton>
                <p className="text-center text-xs text-slate-500">
                  Uses your corporate identity provider and MFA
                </p>
              </div>
            )}

            {requireSsoAuth ? (
              <p className="border-t border-slate-200 pt-3 text-center text-xs text-slate-500">
                Local password sign-in is disabled by your workspace SSO policy.
              </p>
            ) : (
              <>
                {oidcEnabled && (
                  <div className="relative flex items-center py-1" aria-hidden="true">
                    <div className="grow border-t border-slate-200" />
                    <span className="mx-3 shrink-0 text-xs text-slate-500">
                      or sign in with local credentials
                    </span>
                    <div className="grow border-t border-slate-200" />
                  </div>
                )}

                <form
                  noValidate
                  onSubmit={(e) => void handleSubmit(e)}
                  aria-label="Sign in"
                  className="space-y-4"
                >
                  <FormField id="login-username" label="Username" error={fieldErrors.username}>
                    {(controlProps) => (
                      <TextInput
                        {...controlProps}
                        ref={usernameInputRef}
                        type="text"
                        autoComplete="username"
                        required
                        value={username}
                        onChange={(e) => {
                          setUsername(e.target.value);
                          if (fieldErrors.username) {
                            setFieldErrors((prev) => ({ ...prev, username: undefined }));
                          }
                        }}
                        className="mt-1 w-full rounded-md px-3 py-2.5 text-sm"
                      />
                    )}
                  </FormField>
                  <FormField id="login-password" label="Password" error={fieldErrors.password}>
                    {(controlProps) => (
                      <TextInput
                        {...controlProps}
                        ref={passwordInputRef}
                        type="password"
                        autoComplete="current-password"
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

                  <FormErrorSummary error={error} />

                  <ActionButton
                    type="submit"
                    tone={oidcEnabled ? 'outlined' : 'primary'}
                    pending={pending}
                    pendingLabel="Signing in…"
                    disabled={!canSubmit}
                    icon={<LogIn className="h-4 w-4" aria-hidden="true" />}
                    size="lg"
                    className="w-full"
                  >
                    Sign in
                  </ActionButton>

                  <div className="flex flex-wrap items-center justify-center gap-4 pt-1">
                    {signupEnabled && (
                      <button
                        ref={createAccountButtonRef}
                        type="button"
                        onClick={() => {
                          setSignupOpen(true);
                          setForgotPasswordOpen(false);
                          setError(null);
                          setSignupFieldErrors({});
                          setSignupSubmitError(null);
                        }}
                        className="focus-ring-visible rounded-md px-2 py-1 text-xs font-medium text-indigo-700 hover:underline"
                      >
                        Create account
                      </button>
                    )}
                    <button
                      ref={forgotPasswordButtonRef}
                      type="button"
                      onClick={() => {
                        setForgotPasswordOpen(true);
                        setSignupOpen(false);
                        setResetIdentifier(username.trim());
                        setResetFeedback(null);
                        setResetSubmitError(null);
                        setResetFieldError(undefined);
                      }}
                      className="focus-ring-visible rounded-md px-2 py-1 text-xs font-medium text-indigo-700 hover:underline"
                    >
                      Forgot password?
                    </button>
                  </div>
                </form>
              </>
            )}
          </div>
        )}

        {MOCK_LOGIN_HINT && !isSignupView && (
          <p className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-600">
            {MOCK_LOGIN_HINT}
          </p>
        )}
      </div>
    </main>
  );
}
