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
} from 'lucide-react';
import { buildApiUrl, errorMessage } from '../api/client';
import {
  useOidcStatus,
  usePasswordResetStatus,
  useRequestPasswordReset,
} from '../api/publicAuthHooks';
import {
  ActionButton,
  FormErrorSummary,
  FormField,
  TextInput,
  focusFieldById,
  Heading,
} from '../components/FormControls';
import { LoadingStatus } from '../components/LiveStatusRegion';
import {
  PqcKeyStatusBanner,
  isServerDisconnectError,
  usePqcKeyStatus,
} from '../components/PqcKeyStatusBanner';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import { ThemeSwitcher } from '../components/ThemeSwitcher';
import { useSession } from '../context/SessionContext';
import { getUserPolicyDraftSummary, subscribePolicyDrafts } from '../lib/policyDraftStorage';
import { serializeRoute } from '../lib/router';
import { getScreenMeta, type ScreenId } from '../lib/screenMeta';
import { useDocumentTitle } from '../lib/useDocumentTitle';
import { MOCK_LOGIN_HINT } from '../mocks/loginHint';

type ResetFeedback = { kind: 'accepted'; message: string } | { kind: 'rejected'; message: string };

export interface LoginScreenProps {
  /** Preserved destination screen to return to when the expired user signs back in. */
  preservedScreen?: ScreenId | null;
  /** Moves keyboard focus to the Sign in heading after programmatic navigation from a public auth route. */
  focusHeadingOnMount?: boolean;
}

export function LoginScreen({
  preservedScreen = null,
  focusHeadingOnMount = false,
}: LoginScreenProps) {
  useDocumentTitle('Sign in');
  const { login, sessionEndedReason, sessionEndKind, lastSignedInUserId, lastSignedInUsername } =
    useSession();
  const isInvoluntaryExpiry = sessionEndKind === 'involuntary' && sessionEndedReason !== null;
  const expiredUsername = isInvoluntaryExpiry ? (lastSignedInUsername ?? '') : '';
  const [username, setUsername] = useState(expiredUsername);
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<{ username?: string; password?: string }>({});
  const [error, setError] = useState<string | null>(null);
  const [forgotPasswordOpen, setForgotPasswordOpen] = useState(false);
  const [resetIdentifier, setResetIdentifier] = useState('');
  const [resetFieldError, setResetFieldError] = useState<string | undefined>(undefined);
  const [resetSubmitError, setResetSubmitError] = useState<string | null>(null);
  const [resetFeedback, setResetFeedback] = useState<ResetFeedback | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const usernameInputRef = useRef<HTMLInputElement | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  const resetHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const forgotPasswordButtonRef = useRef<HTMLButtonElement | null>(null);
  const prevForgotPasswordOpenRef = useRef(forgotPasswordOpen);

  const pqcStatus = usePqcKeyStatus({ onRecovered: () => setError(null) });
  const oidcStatusQuery = useOidcStatus();
  const resetStatusQuery = usePasswordResetStatus(forgotPasswordOpen);
  const requestPasswordReset = useRequestPasswordReset();

  const oidcStatus = oidcStatusQuery.data;
  const oidcEnabled = oidcStatus?.enabled ?? false;
  const requireSsoAuth = Boolean(oidcEnabled && oidcStatus?.require_sso_auth);
  const ssoProviderLabel = oidcStatus?.provider_label?.trim() || null;
  const ssoButtonLabel = ssoProviderLabel
    ? `Sign in with SSO (${ssoProviderLabel})`
    : 'Sign in with SSO';

  const handleSsoSignIn = () => {
    const preservedPath =
      isInvoluntaryExpiry && preservedScreen
        ? serializeRoute({ screen: preservedScreen, params: {} })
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
      <div className="w-full max-w-sm space-y-4">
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
              Sign in to unbak
            </Heading>
            <p className="text-xs text-slate-500">Governance console</p>
          </div>
        </div>

        <PqcKeyStatusBanner
          ariaLabel="Sign-in security status"
          webCryptoAvailable={pqcStatus.webCryptoAvailable}
          isError={pqcStatus.isOffline}
          error={pqcStatus.offlineError}
          isRetrying={pqcStatus.isRetrying}
          onRetry={() => void pqcStatus.handleRetry()}
          kemKey={pqcStatus.kemKey}
          readyLabel="Encrypted sign-in active"
          loadingLabel="Preparing encrypted sign-in…"
          showSecurityDetails
          detailsId="login-security-details"
          retryReturnFocusRef={expiredUsername ? passwordInputRef : usernameInputRef}
          retryFallbackRef={mainRef}
        />

        {sessionEndedReason && (
          <section
            role="status"
            aria-live="polite"
            className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs leading-relaxed text-amber-900"
          >
            <TriangleExclamationPoint
              className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
              aria-hidden="true"
            />
            <div className="min-w-0 space-y-1">
              <Heading level="card" className="text-amber-950">
                Session expired
              </Heading>
              <p className="text-amber-900">{sessionEndedReason}</p>
              {preservedScreenLabel && (
                <p className="text-amber-900">
                  {expiredUsername
                    ? `Sign in as ${expiredUsername} to return to ${preservedScreenLabel}.`
                    : `Sign in with the same account to return to ${preservedScreenLabel}.`}{' '}
                  {preservedDraftName
                    ? `Your unsaved draft for ${preservedDraftName} is preserved in this tab.`
                    : hasPreservedDrafts
                      ? 'Your unsaved policy drafts are preserved in this tab.'
                      : 'Any unsaved policy drafts stay saved when signing back in with the same account.'}
                </p>
              )}
            </div>
          </section>
        )}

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

            {resetStatusQuery.isLoading ? (
              <LoadingStatus className="flex items-center gap-2 text-xs text-slate-600 py-2">
                <LoaderCircle className="h-4 w-4 animate-spin text-indigo-600" aria-hidden="true" />
                <span>Checking workspace email configuration…</span>
              </LoadingStatus>
            ) : resetStatusQuery.isError ? (
              <QueryErrorBanner
                error={resetStatusQuery.error}
                title="Unable to check password reset availability"
                fallback="Cannot reach unbak-server to verify workspace email configuration."
                onRetry={() => void resetStatusQuery.refetch()}
                isRetrying={resetStatusQuery.isFetching}
                returnFocusRef={resetHeadingRef}
                compact
              />
            ) : resetStatusQuery.data && !resetStatusQuery.data.smtp_configured ? (
              <div
                role="status"
                aria-live="polite"
                aria-atomic="true"
                className="rounded-lg border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-900 space-y-1.5"
              >
                <div className="font-semibold text-amber-950">
                  Self-service email reset is not enabled
                </div>
                <p className="leading-relaxed">
                  Workspace SMTP delivery is not configured yet. Ask a workspace administrator to
                  reset your password from <span className="font-semibold">Users &amp; Access</span>
                  .
                </p>
              </div>
            ) : (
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

                {resetFeedback?.kind === 'accepted' && (
                  <div
                    role="status"
                    aria-live="polite"
                    className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900"
                  >
                    <CircleCheck
                      className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700"
                      aria-hidden="true"
                    />
                    <span>{resetFeedback.message}</span>
                  </div>
                )}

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

                  <div className="flex justify-center pt-1">
                    <button
                      ref={forgotPasswordButtonRef}
                      type="button"
                      onClick={() => {
                        setForgotPasswordOpen(true);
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

        {MOCK_LOGIN_HINT && (
          <p className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-600">
            {MOCK_LOGIN_HINT}
          </p>
        )}
      </div>
    </main>
  );
}
