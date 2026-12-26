import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ScreenLoadingFallback } from './components/ScreenLoadingFallback';
import { LiveAnnouncerProvider, useLiveAnnounce } from './context/LiveAnnouncerContext';
import { ThemeProvider } from './context/ThemeContext';
import { SessionProvider, useSession, type Session } from './context/SessionContext';
import { lazyWithRetry } from './lib/lazyWithRetry';
import { clearAllPolicyDrafts } from './lib/policyDraftStorage';
import { queryRetryDelay, shouldRetryQuery } from './lib/queryRetry';
import { resolveInitialRoute, serializeRoute, type AppRoute } from './lib/router';
import { resolveDefaultScreen } from './lib/screenAccess';
import { getScreenMeta, type ScreenId } from './lib/screenMeta';
import { useDocumentTitle } from './lib/useDocumentTitle';
import { LoginScreen } from './screens/LoginScreen';

type PublicAuthRoute =
  { kind: 'invite'; token: string } | { kind: 'password-reset'; token: string } | null;

function parsePublicAuthRoute(pathname: string): PublicAuthRoute {
  const inviteMatch = /^\/invite\/([^/]+)\/?$/.exec(pathname);
  if (inviteMatch?.[1]) {
    try {
      return { kind: 'invite', token: decodeURIComponent(inviteMatch[1]) };
    } catch {
      return { kind: 'invite', token: inviteMatch[1] };
    }
  }
  const resetMatch = /^\/reset-password\/([^/]+)\/?$/.exec(pathname);
  if (resetMatch?.[1]) {
    try {
      return { kind: 'password-reset', token: decodeURIComponent(resetMatch[1]) };
    } catch {
      return { kind: 'password-reset', token: resetMatch[1] };
    }
  }
  return null;
}

const AuthenticatedWorkspace = lazyWithRetry(
  () => import('./AuthenticatedWorkspace').then((m) => ({ default: m.AuthenticatedWorkspace })),
  { id: 'workspace' },
);

const InviteActivationScreen = lazyWithRetry(
  () =>
    import('./screens/InviteActivationScreen').then((m) => ({
      default: m.InviteActivationScreen,
    })),
  { id: 'invite-activation' },
);

const PasswordResetScreen = lazyWithRetry(
  () =>
    import('./screens/PasswordResetScreen').then((m) => ({
      default: m.PasswordResetScreen,
    })),
  { id: 'password-reset' },
);

export interface AppProps {
  initialScreen?: ScreenId;
  /** Pre-authenticated session (tests only); without it the login screen is shown. */
  initialSession?: Session;
}

export function App({ initialScreen, initialSession }: AppProps) {
  const queryClient = useMemo(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: shouldRetryQuery,
            retryDelay: queryRetryDelay,
            refetchOnWindowFocus: false,
          },
        },
      }),
    [],
  );

  return (
    <ThemeProvider>
      <LiveAnnouncerProvider>
        <QueryClientProvider client={queryClient}>
          <SessionProvider initialSession={initialSession}>
            <AuthenticatedApp initialScreen={initialScreen} />
          </SessionProvider>
        </QueryClientProvider>
      </LiveAnnouncerProvider>
    </ThemeProvider>
  );
}

function AuthenticatedApp({ initialScreen }: { initialScreen?: ScreenId }) {
  const { user, sessionEndKind } = useSession();
  const announce = useLiveAnnounce();
  const defaultScreen: ScreenId =
    initialScreen ?? (user ? resolveDefaultScreen(user.permissions) : 'connections');
  const [activeScreen, setActiveScreen] = useState<ScreenId>(
    () => resolveInitialRoute(defaultScreen).screen,
  );
  const [publicRoute, setPublicRoute] = useState<PublicAuthRoute>(() =>
    parsePublicAuthRoute(window.location.pathname),
  );

  useEffect(() => {
    const onPopState = () => setPublicRoute(parsePublicAuthRoute(window.location.pathname));
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const handleBackToSignIn = () => {
    if (window.location.pathname !== '/') {
      window.history.replaceState(null, '', '/');
    }
    setPublicRoute(null);
  };

  const nextUserId = user?.id ?? null;
  const [trackedUserId, setTrackedUserId] = useState<string | null>(nextUserId);
  const [hasSignedOutOrSwitched, setHasSignedOutOrSwitched] = useState<boolean>(false);
  const [expiredSession, setExpiredSession] = useState<{
    userId: string;
    screen: ScreenId;
  } | null>(null);
  if (trackedUserId !== nextUserId) {
    const leavingSignedInSession = trackedUserId !== null;
    setTrackedUserId(nextUserId);
    if (leavingSignedInSession && nextUserId === null && sessionEndKind === 'involuntary') {
      setHasSignedOutOrSwitched(false);
      setExpiredSession({ userId: trackedUserId, screen: activeScreen });
    } else if (leavingSignedInSession) {
      setHasSignedOutOrSwitched(true);
      setExpiredSession(null);
      setActiveScreen(defaultScreen);
    } else if (nextUserId !== null) {
      if (expiredSession !== null) {
        const sameExpiredUser = expiredSession.userId === nextUserId;
        setHasSignedOutOrSwitched(!sameExpiredUser);
        setExpiredSession(null);
        setActiveScreen(
          sameExpiredUser ? resolveInitialRoute(defaultScreen).screen : defaultScreen,
        );
      } else {
        setActiveScreen(
          hasSignedOutOrSwitched ? defaultScreen : resolveInitialRoute(defaultScreen).screen,
        );
      }
    }
  }

  // Clear previous user's sessionStorage drafts and reset URL on voluntary sign-out or direct user switch.
  // Involuntary expiry keeps the expiring user's drafts and URL intact for same-user re-authentication.
  const prevUserIdRef = useRef<string | null>(nextUserId);
  useEffect(() => {
    const prevUserId = prevUserIdRef.current;
    if (prevUserId !== null && prevUserId !== nextUserId) {
      const isInvoluntaryExpiry = nextUserId === null && sessionEndKind === 'involuntary';
      if (!isInvoluntaryExpiry) {
        clearAllPolicyDrafts(prevUserId);
        const nextUrl =
          nextUserId === null
            ? initialScreen
              ? serializeRoute({ screen: initialScreen, params: {} })
              : '/'
            : serializeRoute({ screen: defaultScreen, params: {} } satisfies AppRoute);
        const currentUrl = `${window.location.pathname}${window.location.search}`;
        if (nextUrl !== currentUrl) {
          window.history.replaceState(null, '', nextUrl);
        }
      }
    }
    prevUserIdRef.current = nextUserId;
  }, [nextUserId, initialScreen, defaultScreen, sessionEndKind]);

  const activeNav = getScreenMeta(activeScreen);
  useDocumentTitle(user ? activeNav.label : null);

  const currentView = user ? activeNav.label : 'Sign in';
  const prevViewRef = useRef<string | null>(null);
  useEffect(() => {
    if (prevViewRef.current !== null && prevViewRef.current !== currentView) {
      announce(user ? `Navigated to ${activeNav.label}` : 'Signed out. Sign in to unbak');
    }
    prevViewRef.current = currentView;
  }, [announce, currentView, user, activeNav.label]);

  useEffect(() => {
    return () => {
      AuthenticatedWorkspace.resetIfFailed();
    };
  }, [nextUserId]);

  const publicRouteKind = publicRoute?.kind ?? null;
  const publicRouteToken = publicRoute?.token ?? null;
  useEffect(() => {
    return () => {
      if (publicRouteKind === 'invite') {
        InviteActivationScreen.resetIfFailed();
      } else if (publicRouteKind === 'password-reset') {
        PasswordResetScreen.resetIfFailed();
      }
    };
  }, [publicRouteKind, publicRouteToken, nextUserId]);

  if (!user) {
    if (publicRoute?.kind === 'invite') {
      return (
        <ErrorBoundary
          key={`invite:${publicRoute.token}`}
          fullScreen
          title="Unable to load account activation."
          description="This screen could not be loaded. Click Try again to retry."
          onReset={() => {
            InviteActivationScreen.reset();
          }}
        >
          <Suspense fallback={<ScreenLoadingFallback />}>
            <InviteActivationScreen token={publicRoute.token} onBackToSignIn={handleBackToSignIn} />
          </Suspense>
        </ErrorBoundary>
      );
    }
    if (publicRoute?.kind === 'password-reset') {
      return (
        <ErrorBoundary
          key={`password-reset:${publicRoute.token}`}
          fullScreen
          title="Unable to load password reset."
          description="This screen could not be loaded. Click Try again to retry."
          onReset={() => {
            PasswordResetScreen.reset();
          }}
        >
          <Suspense fallback={<ScreenLoadingFallback />}>
            <PasswordResetScreen token={publicRoute.token} onBackToSignIn={handleBackToSignIn} />
          </Suspense>
        </ErrorBoundary>
      );
    }
    return (
      <LoginScreen
        preservedScreen={sessionEndKind === 'involuntary' ? (expiredSession?.screen ?? null) : null}
      />
    );
  }

  return (
    <ErrorBoundary
      key={user.id}
      title="Unable to load workspace."
      description="Your session is still active. Click Try again to reload the console."
      onReset={() => {
        AuthenticatedWorkspace.reset();
      }}
    >
      <Suspense fallback={<ScreenLoadingFallback />}>
        <AuthenticatedWorkspace
          initialScreen={defaultScreen}
          resetToDefaultOnMount={hasSignedOutOrSwitched}
          user={user}
          onActiveScreenChange={setActiveScreen}
        />
      </Suspense>
    </ErrorBoundary>
  );
}
