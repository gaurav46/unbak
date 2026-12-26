import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type SubmitEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronRight,
  KeyRound,
  Loader2,
  LogIn,
  Mail,
  RefreshCw,
  Shield,
} from 'lucide-react';
import { ApiClientError, errorMessage } from '../api/client';
import { usePasswordResetStatus, useRequestPasswordReset } from '../api/hooks';
import { usePqcKeys } from '../api/pqcKeys';
import {
  ActionButton,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  TextInput,
  focusFieldById,
} from '../components/FormControls';
import { LoadingStatus } from '../components/LiveStatusRegion';
import { SecureContextBanner } from '../components/SecureContextBanner';
import { ThemeSwitcher } from '../components/ThemeSwitcher';
import { useSession } from '../context/SessionContext';
import { getUserPolicyDraftSummary, subscribePolicyDrafts } from '../lib/policyDraftStorage';
import { isWebCryptoAvailable, shortFingerprint } from '../lib/pqcCommon';
import { getScreenMeta, type ScreenId } from '../lib/screenMeta';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { useDocumentTitle } from '../lib/useDocumentTitle';
import { MOCK_LOGIN_HINT } from '../mocks/loginHint';

const OFFLINE_KEY_FETCH_MESSAGE = 'Cannot reach unbak-server to fetch the encryption key.';

function offlineKeyErrorDetail(error: unknown): string {
  if (
    error instanceof ApiClientError &&
    (error.code === 'SERVER_UNREACHABLE' || error.code === 'NETWORK_ERROR')
  ) {
    return OFFLINE_KEY_FETCH_MESSAGE;
  }
  return errorMessage(error, OFFLINE_KEY_FETCH_MESSAGE);
}

export interface LoginScreenProps {
  /** Preserved destination screen to return to when the expired user signs back in. */
  preservedScreen?: ScreenId | null;
}

export function LoginScreen({ preservedScreen = null }: LoginScreenProps) {
  useDocumentTitle('Sign in');
  const { login, sessionEndedReason, sessionEndKind, lastSignedInUserId, lastSignedInUsername } =
    useSession();
  const pqcKeysQuery = usePqcKeys({ refetchOnWindowFocus: true, retry: false });
  const isInvoluntaryExpiry = sessionEndKind === 'involuntary' && sessionEndedReason !== null;
  const expiredUsername = isInvoluntaryExpiry ? (lastSignedInUsername ?? '') : '';
  const [username, setUsername] = useState(expiredUsername);
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<{ username?: string; password?: string }>({});
  const [error, setError] = useState<string | null>(null);
  const [retryingError, setRetryingError] = useState<unknown>(null);
  const [securityDetailsOpen, setSecurityDetailsOpen] = useState(false);
  const [forgotPasswordOpen, setForgotPasswordOpen] = useState(false);
  const [resetIdentifier, setResetIdentifier] = useState('');
  const [resetFieldError, setResetFieldError] = useState<string | undefined>(undefined);
  const [resetSubmitError, setResetSubmitError] = useState<string | null>(null);
  const [resetConfirmation, setResetConfirmation] = useState<string | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const usernameInputRef = useRef<HTMLInputElement | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  const resetHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const forgotPasswordButtonRef = useRef<HTMLButtonElement | null>(null);
  const prevForgotPasswordOpenRef = useRef(forgotPasswordOpen);

  const resetStatusQuery = usePasswordResetStatus(forgotPasswordOpen);
  const requestPasswordReset = useRequestPasswordReset();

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
    }
  }, [expiredUsername]);

  useEffect(() => {
    const wasOpen = prevForgotPasswordOpenRef.current;
    prevForgotPasswordOpenRef.current = forgotPasswordOpen;
    if (!wasOpen && forgotPasswordOpen) {
      resetHeadingRef.current?.focus();
    } else if (wasOpen && !forgotPasswordOpen) {
      forgotPasswordButtonRef.current?.focus();
    }
  }, [forgotPasswordOpen]);

  const webCryptoAvailable = isWebCryptoAvailable();
  const kemKey = pqcKeysQuery.data?.credential_kem;
  const isOffline = pqcKeysQuery.isError || retryingError !== null;
  const isRetrying = pqcKeysQuery.isFetching || retryingError !== null;
  const offlineError = pqcKeysQuery.isError ? pqcKeysQuery.error : retryingError;
  const canSubmit = webCryptoAvailable && Boolean(kemKey) && !isOffline;

  const armOfflineRetryFocusRestore = useDismissFocusRestore({
    isVisible: isOffline,
    returnFocusRef: expiredUsername ? passwordInputRef : usernameInputRef,
    fallbackRef: mainRef,
  });

  const prevDataUpdatedAt = useRef(pqcKeysQuery.dataUpdatedAt);
  useEffect(() => {
    if (pqcKeysQuery.dataUpdatedAt > prevDataUpdatedAt.current && !pqcKeysQuery.isError && kemKey) {
      setError(null);
    }
    prevDataUpdatedAt.current = pqcKeysQuery.dataUpdatedAt;
  }, [pqcKeysQuery.dataUpdatedAt, pqcKeysQuery.isError, kemKey]);

  const handleRetry = async () => {
    armOfflineRetryFocusRestore();
    setRetryingError(pqcKeysQuery.error ?? new Error(OFFLINE_KEY_FETCH_MESSAGE));
    try {
      const result = await pqcKeysQuery.refetch();
      if (!result.isError && result.data?.credential_kem) {
        setError(null);
      }
    } finally {
      setRetryingError(null);
    }
  };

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
      if (
        err instanceof ApiClientError &&
        (err.code === 'SERVER_UNREACHABLE' || err.code === 'NETWORK_ERROR')
      ) {
        setRetryingError(err);
        try {
          await pqcKeysQuery.refetch();
        } finally {
          setRetryingError(null);
        }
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
    setResetConfirmation(null);
    try {
      const resp = await requestPasswordReset.mutateAsync({ identifier: trimmed });
      setResetConfirmation(resp.message);
    } catch (err) {
      setResetSubmitError(errorMessage(err, 'Unable to submit password reset request.'));
    }
  };

  return (
    <main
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
            <h1 className="text-[22px] leading-7 font-medium text-slate-900">Sign in to unbak</h1>
            <p className="text-xs text-slate-500">Governance console</p>
          </div>
        </div>

        {!webCryptoAvailable ? (
          <SecureContextBanner ariaLabel="Sign-in security status" />
        ) : isOffline ? (
          <section
            aria-label="Sign-in security status"
            className="flex items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-900"
          >
            <div role="alert" className="flex items-start gap-2.5 min-w-0">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-700" aria-hidden="true" />
              <div className="min-w-0">
                <div className="font-semibold leading-snug text-rose-900">Server unreachable</div>
                <div className="mt-0.5 text-[11px] leading-tight text-rose-700">
                  {offlineKeyErrorDetail(offlineError)}
                </div>
              </div>
            </div>
            <OutlinedButton
              tone="danger"
              disabled={isRetrying}
              onClick={() => void handleRetry()}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors"
            >
              <RefreshCw
                className={`h-3 w-3 ${isRetrying ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>{isRetrying ? 'Retrying…' : 'Retry'}</span>
            </OutlinedButton>
          </section>
        ) : kemKey ? (
          <section
            aria-label="Sign-in security status"
            className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900 space-y-2"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <KeyRound className="h-4 w-4 shrink-0" aria-hidden="true" />
                <div className="font-semibold">Encrypted sign-in active</div>
              </div>
              <button
                type="button"
                aria-expanded={securityDetailsOpen}
                aria-controls={securityDetailsOpen ? 'login-security-details' : undefined}
                onClick={() => setSecurityDetailsOpen((prev) => !prev)}
                className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-emerald-900 hover:bg-emerald-100"
              >
                <ChevronRight
                  className={`h-3 w-3 transition-transform ${securityDetailsOpen ? 'rotate-90' : ''}`}
                  aria-hidden="true"
                />
                Security details
              </button>
            </div>
            {securityDetailsOpen && (
              <div
                id="login-security-details"
                className="rounded-lg border border-emerald-200/80 bg-white/75 px-2.5 py-1.5 text-[11px] text-emerald-950 space-y-0.5"
              >
                <div className="font-medium">
                  Post-quantum key encapsulation (ML-KEM-768 + ML-DSA-65)
                </div>
                <div className="truncate font-mono opacity-85">
                  {`${kemKey.key_id} · ${shortFingerprint(kemKey.fingerprint_sha256)}`}
                </div>
              </div>
            )}
          </section>
        ) : (
          <section
            aria-label="Sign-in security status"
            className="flex items-center gap-2.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700"
          >
            <div role="status" className="flex items-center gap-2.5 min-w-0">
              <Loader2
                className="h-4 w-4 shrink-0 animate-spin text-slate-500"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <div className="font-semibold text-slate-800">Connecting to unbak-server…</div>
                <div className="truncate text-[11px] text-slate-500">
                  Preparing encrypted sign-in…
                </div>
              </div>
            </div>
          </section>
        )}

        {sessionEndedReason && (
          <section
            role="status"
            aria-live="polite"
            className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs leading-relaxed text-amber-900"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden="true" />
            <div className="min-w-0 space-y-1">
              <h2 className="font-semibold text-amber-950">Session expired</h2>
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

        {forgotPasswordOpen ? (
          <section
            aria-label="Reset password"
            className="rounded-xl border border-outline bg-white p-6 space-y-4"
          >
            <div className="space-y-1">
              <h2
                ref={resetHeadingRef}
                tabIndex={-1}
                className="focus-ring-visible text-base font-semibold text-slate-900"
              >
                Reset your password
              </h2>
              <p className="text-xs text-slate-600">
                Request a one-time password reset link sent via your workspace SMTP relay.
              </p>
            </div>

            {resetStatusQuery.isLoading ? (
              <LoadingStatus className="flex items-center gap-2 text-xs text-slate-600 py-2">
                <Loader2 className="h-4 w-4 animate-spin text-indigo-600" aria-hidden="true" />
                <span>Checking workspace email configuration…</span>
              </LoadingStatus>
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

                {resetConfirmation && (
                  <div
                    role="status"
                    aria-live="polite"
                    className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900"
                  >
                    <CheckCircle2
                      className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700"
                      aria-hidden="true"
                    />
                    <span>{resetConfirmation}</span>
                  </div>
                )}

                <ActionButton
                  type="submit"
                  tone="primary"
                  pending={requestPasswordReset.isPending}
                  pendingLabel="Sending reset link…"
                  icon={<Mail className="h-4 w-4" aria-hidden="true" />}
                  className="w-full rounded-full px-3 py-2 text-sm font-semibold"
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
                setResetConfirmation(null);
              }}
              className="focus-ring-visible inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium text-indigo-700 hover:text-indigo-900"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Back to sign in</span>
            </button>
          </section>
        ) : (
          <form
            noValidate
            onSubmit={(e) => void handleSubmit(e)}
            aria-label="Sign in"
            className="rounded-xl border border-slate-200 bg-white p-6 space-y-4"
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
              tone="primary"
              pending={pending}
              pendingLabel="Signing in…"
              disabled={!canSubmit}
              icon={<LogIn className="h-4 w-4" aria-hidden="true" />}
              className="w-full rounded-full px-3 py-2 text-sm font-semibold"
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
                  setResetConfirmation(null);
                  setResetSubmitError(null);
                  setResetFieldError(undefined);
                }}
                className="focus-ring-visible rounded-md px-2 py-1 text-xs font-medium text-indigo-700 hover:underline"
              >
                Forgot password?
              </button>
            </div>
          </form>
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
