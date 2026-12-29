import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, LoaderCircle, Shield, TriangleExclamationPoint } from 'lucide-react';
import { errorMessage } from '../api/client';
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
  error: string | null;
  onBackToSignIn: (options?: { preserveHistory?: boolean }) => void;
  onExchanged?: () => void;
}

function sanitizeReturnTo(raw: string | null): string {
  if (!raw) return '/';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/auth/')) {
    return '/';
  }
  return trimmed;
}

export function OidcCallbackScreen({
  code,
  returnTo,
  error: initialError,
  onBackToSignIn,
  onExchanged,
}: OidcCallbackScreenProps) {
  useDocumentTitle('Completing SSO sign-in');
  const { activateSession } = useSession();
  const exchangeMutation = useExchangeOidcCode();
  const [exchangeError, setExchangeError] = useState<string | null>(() => {
    if (initialError) return initialError;
    if (!code) return 'Missing single sign-on authorization code. Please sign in again.';
    return null;
  });
  const attemptedCodeRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const { mutateAsync } = exchangeMutation;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (initialError || !code) return;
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
        setExchangeError(
          errorMessage(err, 'Single sign-on verification failed. Please sign in again.'),
        );
      }
    })();
  }, [activateSession, code, initialError, mutateAsync, onExchanged, returnTo]);

  return (
    <main
      id="main-content"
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
            <Heading as="h1" level="page">
              Single Sign-On
            </Heading>
            <p className="text-xs text-slate-500">Governance console</p>
          </div>
        </div>

        <section
          aria-label="Single sign-on callback status"
          className="rounded-xl border border-slate-200 bg-white p-6 space-y-4"
        >
          {exchangeError ? (
            <>
              <div
                role="alert"
                className="flex items-start gap-2.5 rounded-lg border border-rose-200 bg-rose-50 p-3.5 text-xs leading-relaxed text-rose-900"
              >
                <TriangleExclamationPoint
                  className="mt-0.5 h-4 w-4 shrink-0 text-rose-600"
                  aria-hidden="true"
                />
                <div className="space-y-1">
                  <Heading level="card" className="text-rose-950">
                    Unable to complete SSO sign-in
                  </Heading>
                  <p>{exchangeError}</p>
                </div>
              </div>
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
      </div>
    </main>
  );
}
