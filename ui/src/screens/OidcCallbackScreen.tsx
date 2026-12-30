import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, LoaderCircle, RefreshCw, Shield, TriangleExclamationPoint } from 'lucide-react';
import { buildApiUrl, errorMessage } from '../api/client';
import { useExchangeOidcCode } from '../api/publicAuthHooks';
import { ActionButton, Heading } from '../components/FormControls';
import { LoadingStatus } from '../components/LiveStatusRegion';
import { ThemeSwitcher } from '../components/ThemeSwitcher';
import { useSession } from '../context/SessionContext';
import { replaceIndexedHistoryState } from '../lib/historyState';
import { useDocumentTitle } from '../lib/useDocumentTitle';

export interface OidcCallbackScreenProps {
  code: string | null;
  returnTo: string | null;
  errorCode: string | null;
  error: string | null;
  onBackToSignIn: (options?: { preserveHistory?: boolean }) => void;
  onExchanged?: () => void;
  /** Optional override for navigating to the OIDC authorize endpoint (primarily for tests). */
  onRetrySso?: (authorizeUrl: string) => void;
}

type KnownOidcErrorCode =
  | 'sso_disabled'
  | 'consent_canceled'
  | 'session_expired'
  | 'account_disabled'
  | 'role_mapping_missing'
  | 'rate_limited'
  | 'provider_error';

interface OidcErrorCopy {
  message: string;
  hint: string;
  retryable: boolean;
}

const OIDC_ERROR_COPY: Record<KnownOidcErrorCode, OidcErrorCopy> = {
  sso_disabled: {
    message: 'Single sign-on is not enabled for this workspace.',
    hint: 'Sign in with your local account or contact your workspace administrator to enable SSO.',
    retryable: false,
  },
  consent_canceled: {
    message: 'Sign-in was canceled before your identity provider granted access.',
    hint: 'Start a new SSO sign-in when you are ready, or return to the sign-in screen.',
    retryable: true,
  },
  session_expired: {
    message:
      'Your single sign-on session expired before your identity provider responded. Start a new SSO sign-in to continue.',
    hint: 'Need help? Contact your workspace administrator if this issue persists.',
    retryable: true,
  },
  account_disabled: {
    message: 'Your Unbak account is currently disabled and cannot sign in with SSO.',
    hint: 'Contact your workspace administrator to reactivate your account.',
    retryable: false,
  },
  role_mapping_missing: {
    message: 'Your identity provider groups do not match any configured Unbak workspace role.',
    hint: 'Ask your workspace administrator to assign you to an authorized SSO group.',
    retryable: false,
  },
  rate_limited: {
    message:
      'Too many single sign-on attempts are in progress right now. Wait a moment and try again.',
    hint: 'If sign-in continues to fail, contact your workspace administrator.',
    retryable: true,
  },
  provider_error: {
    message: 'We could not verify your sign-in with the identity provider.',
    hint: 'Try SSO again in a moment, or contact your workspace administrator if the issue persists.',
    retryable: true,
  },
};

const GENERIC_OIDC_ERROR_COPY: OidcErrorCopy = {
  message: 'Single sign-on could not be completed. Start a new SSO sign-in to try again.',
  hint: 'Need help? Contact your workspace administrator if this issue persists.',
  retryable: true,
};

const MISSING_CODE_ERROR_COPY: OidcErrorCopy = {
  message: 'Missing single sign-on authorization code. Start a new SSO sign-in to continue.',
  hint: 'Need help? Contact your workspace administrator if this issue persists.',
  retryable: true,
};

function isKnownOidcErrorCode(value: string): value is KnownOidcErrorCode {
  return Object.hasOwn(OIDC_ERROR_COPY, value);
}

function resolveInitialOidcError(
  errorCode: string | null,
  legacyError: string | null,
  code: string | null,
): OidcErrorCopy | null {
  if (errorCode) {
    return isKnownOidcErrorCode(errorCode) ? OIDC_ERROR_COPY[errorCode] : GENERIC_OIDC_ERROR_COPY;
  }
  if (legacyError) {
    const normalized = legacyError.toLowerCase();
    if (normalized === 'access_denied') {
      return OIDC_ERROR_COPY.consent_canceled;
    }
    return isKnownOidcErrorCode(normalized) ? OIDC_ERROR_COPY[normalized] : GENERIC_OIDC_ERROR_COPY;
  }
  if (!code) {
    return MISSING_CODE_ERROR_COPY;
  }
  return null;
}

function sanitizeReturnTo(raw: string | null): string {
  if (!raw) return '/';
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/auth/') ||
    trimmed.includes('\\')
  ) {
    return '/';
  }
  return trimmed;
}

export function OidcCallbackScreen({
  code,
  returnTo,
  errorCode,
  error: initialError,
  onBackToSignIn,
  onExchanged,
  onRetrySso,
}: OidcCallbackScreenProps) {
  const { activateSession } = useSession();
  const exchangeMutation = useExchangeOidcCode();
  const [errorState, setErrorState] = useState<OidcErrorCopy | null>(() =>
    resolveInitialOidcError(errorCode, initialError, code),
  );
  useDocumentTitle(errorState ? 'SSO sign-in error' : 'Completing SSO sign-in');

  const attemptedCodeRef = useRef<string | null>(null);
  const scrubbedErrorHistoryRef = useRef(false);
  const mountedRef = useRef(true);
  const { mutateAsync } = exchangeMutation;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const hasInitialError = Boolean(errorCode || initialError || !code);
    if (hasInitialError) {
      if (!scrubbedErrorHistoryRef.current) {
        scrubbedErrorHistoryRef.current = true;
        // Scrub error_code / return_to query parameters from the address bar and browser history.
        replaceIndexedHistoryState('/auth/oidc/callback');
      }
      return;
    }
    if (!code) return;
    if (attemptedCodeRef.current === code) return;
    attemptedCodeRef.current = code;

    // Immediately scrub the single-use authorization code from the address bar / history.
    replaceIndexedHistoryState(sanitizeReturnTo(returnTo));

    void (async () => {
      try {
        const loginResponse = await mutateAsync({ code });
        if (!mountedRef.current) return;
        onExchanged?.();
        activateSession(loginResponse);
      } catch (err) {
        if (!mountedRef.current) return;
        setErrorState({
          message: errorMessage(err, 'Single sign-on verification failed. Please sign in again.'),
          hint: 'Start a new SSO sign-in to continue, or return to the sign-in screen.',
          retryable: true,
        });
      }
    })();
  }, [activateSession, code, errorCode, initialError, mutateAsync, onExchanged, returnTo]);

  const handleRetrySso = () => {
    const safeReturnTo = sanitizeReturnTo(returnTo);
    const authorizeUrl = buildApiUrl(
      '/auth/oidc/authorize',
      undefined,
      safeReturnTo !== '/' ? { return_to: safeReturnTo } : undefined,
    );
    if (onRetrySso) {
      onRetrySso(authorizeUrl);
      return;
    }
    window.location.assign(authorizeUrl);
  };

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="focus-ring-visible relative min-h-screen bg-surface flex items-center justify-center px-4 py-16"
    >
      <div className="absolute right-4 top-4">
        <ThemeSwitcher />
      </div>
      <div className="w-full max-w-[420px] space-y-5">
        <section
          aria-label="Single sign-on callback status"
          className="rounded-xl border border-slate-200 bg-white p-6 space-y-5"
        >
          <div className="flex items-center gap-3.5">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-primary-container text-on-primary-container">
              <Shield className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <Heading as="h1" level="page">
                Single Sign-On
              </Heading>
              <p className="text-xs text-slate-500">Governance console</p>
            </div>
          </div>

          {errorState ? (
            <>
              <div
                role="alert"
                className="flex items-start gap-3 rounded-lg border border-rose-200 bg-rose-50 p-4 text-xs leading-relaxed text-rose-900"
              >
                <TriangleExclamationPoint
                  className="mt-0.5 h-4 w-4 shrink-0 text-rose-600"
                  aria-hidden="true"
                />
                <div className="space-y-1">
                  <Heading level="card" className="text-rose-950">
                    Unable to complete SSO sign-in
                  </Heading>
                  <p>{errorState.message}</p>
                </div>
              </div>

              <p className="text-xs leading-relaxed text-slate-600">{errorState.hint}</p>

              <div className="flex flex-col gap-2.5">
                {errorState.retryable ? (
                  <>
                    <ActionButton
                      type="button"
                      tone="primary"
                      size="lg"
                      icon={<RefreshCw className="h-4 w-4" aria-hidden="true" />}
                      onClick={handleRetrySso}
                      className="w-full"
                    >
                      Try SSO again
                    </ActionButton>
                    <ActionButton
                      type="button"
                      tone="outlined"
                      size="lg"
                      icon={<ArrowLeft className="h-4 w-4" aria-hidden="true" />}
                      onClick={() => onBackToSignIn()}
                      className="w-full"
                    >
                      Back to sign in
                    </ActionButton>
                  </>
                ) : (
                  <ActionButton
                    type="button"
                    tone="primary"
                    size="lg"
                    icon={<ArrowLeft className="h-4 w-4" aria-hidden="true" />}
                    onClick={() => onBackToSignIn()}
                    className="w-full"
                  >
                    Back to sign in
                  </ActionButton>
                )}
              </div>
            </>
          ) : (
            <LoadingStatus className="flex items-center gap-3 py-2 text-sm text-slate-700">
              <LoaderCircle
                className="h-5 w-5 shrink-0 animate-spin text-indigo-600"
                aria-hidden="true"
              />
              <div>
                <p className="font-medium text-slate-900">Completing SSO sign-in…</p>
                <p className="text-xs text-slate-500">
                  Verifying identity provider assertion and syncing workspace roles.
                </p>
              </div>
            </LoadingStatus>
          )}
        </section>

        <p className="text-center text-xs text-slate-500">
          Unbak Governance Console · Single Sign-On
        </p>
      </div>
    </main>
  );
}
