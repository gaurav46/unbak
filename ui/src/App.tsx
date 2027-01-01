import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ScreenLoadingFallback } from './components/ScreenLoadingFallback';
import { LiveAnnouncerProvider, useLiveAnnounce } from './context/LiveAnnouncerContext';
import { ThemeProvider } from './context/ThemeContext';
import { SessionProvider, useSession, type Session } from './context/SessionContext';
import { pushIndexedHistoryState, replaceIndexedHistoryState } from './lib/historyState';
import { lazyWithRetry } from './lib/lazyWithRetry';
import { clearAllWizardStates } from './lib/pipelineSetupWizard';
import { clearAllPolicyDrafts } from './lib/policyDraftStorage';
import { queryRetryDelay, shouldRetryQuery } from './lib/queryRetry';
import {
  parsePublicAuthRoute,
  resolveInitialRoute,
  serializeRoute,
  type AppRoute,
  type PublicAuthRoute,
} from './lib/router';
import { resolveDefaultScreen } from './lib/screenAccess';
import { getScreenMeta, type ScreenId } from './lib/screenMeta';
import { useDocumentTitle } from './lib/useDocumentTitle';

const AuthenticatedWorkspace = lazyWithRetry(
  () => import('./AuthenticatedWorkspace').then((m) => ({ default: m.AuthenticatedWorkspace })),
  { id: 'workspace' },
);

const LoginScreen = lazyWithRetry(
  () => import('./screens/LoginScreen').then((m) => ({ default: m.LoginScreen })),
  { id: 'login' },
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

const OidcCallbackScreen = lazyWithRetry(
  () =>
    import('./screens/OidcCallbackScreen').then((m) => ({
      default: m.OidcCallbackScreen,
    })),
  { id: 'oidc-callback' },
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
  const { user, sessionEndKind, logout } = useSession();
  const announce = useLiveAnnounce();
  const defaultScreen: ScreenId =
    initialScreen ??
    (user
      ? resolveDefaultScreen(user.permissions, Boolean(user.is_platform_admin))
      : 'connections');
  const [activeScreen, setActiveScreen] = useState<ScreenId>(
    () => resolveInitialRoute(defaultScreen).screen,
  );
  const [activeRoute, setActiveRoute] = useState<AppRoute>(() =>
    resolveInitialRoute(defaultScreen),
  );
  const [publicRoute, setPublicRoute] = useState<PublicAuthRoute>(() =>
    parsePublicAuthRoute(window.location.pathname, window.location.search),
  );
  const [preservePublicRouteOnSignOut, setPreservePublicRouteOnSignOut] = useState(false);
  const [focusSignInHeading, setFocusSignInHeading] = useState(false);
  const activeRouteRef = useRef<AppRoute>(activeRoute);

  useEffect(() => {
    activeRouteRef.current = activeRoute;
  }, [activeRoute]);

  useEffect(() => {
    const onPopState = () => {
      const nextPublicRoute = parsePublicAuthRoute(
        window.location.pathname,
        window.location.search,
      );
      if (nextPublicRoute !== null) {
        setFocusSignInHeading(false);
      }
      setPublicRoute(nextPublicRoute);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const handleBackToSignIn = (options?: { preserveHistory?: boolean }) => {
    if (window.location.pathname !== '/') {
      if (options?.preserveHistory) {
        pushIndexedHistoryState('/');
      } else {
        replaceIndexedHistoryState('/');
      }
    }
    setFocusSignInHeading(true);
    setPublicRoute(null);
  };

  const handleInviteActivated = () => {
    setPublicRoute(null);
  };

  const handleStaySignedIn = useCallback(() => {
    setPublicRoute(null);
    const restoreUrl = serializeRoute(activeRouteRef.current);
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (restoreUrl !== currentUrl) {
      replaceIndexedHistoryState(restoreUrl);
    }
  }, []);

  const handleSignOutAndContinue = useCallback(() => {
    setPreservePublicRouteOnSignOut(true);
    logout();
  }, [logout]);

  const nextUserId = user?.id ?? null;
  const [trackedUserId, setTrackedUserId] = useState<string | null>(nextUserId);
  const [hasSignedOutOrSwitched, setHasSignedOutOrSwitched] = useState<boolean>(false);
  const [expiredSession, setExpiredSession] = useState<{
    userId: string;
    route: AppRoute;
  } | null>(null);
  if (trackedUserId !== nextUserId) {
    const leavingSignedInSession = trackedUserId !== null;
    setTrackedUserId(nextUserId);
    if (leavingSignedInSession && nextUserId === null && sessionEndKind === 'involuntary') {
      setHasSignedOutOrSwitched(false);
      setExpiredSession({ userId: trackedUserId, route: activeRoute });
      setPublicRoute(null);
      setPreservePublicRouteOnSignOut(false);
    } else if (leavingSignedInSession) {
      setHasSignedOutOrSwitched(true);
      setExpiredSession(null);
      setActiveScreen(defaultScreen);
      setActiveRoute({ screen: defaultScreen, params: {} });
      if (nextUserId === null && preservePublicRouteOnSignOut) {
        setPreservePublicRouteOnSignOut(false);
      } else {
        setPublicRoute(null);
        setPreservePublicRouteOnSignOut(false);
      }
    } else if (nextUserId !== null) {
      setFocusSignInHeading(false);
      if (expiredSession !== null) {
        const sameExpiredUser = expiredSession.userId === nextUserId;
        setHasSignedOutOrSwitched(!sameExpiredUser);
        setExpiredSession(null);
        const restoredRoute = sameExpiredUser
          ? resolveInitialRoute(defaultScreen)
          : { screen: defaultScreen, params: {} };
        setActiveScreen(restoredRoute.screen);
        setActiveRoute(restoredRoute);
      } else {
        const nextRoute = hasSignedOutOrSwitched
          ? { screen: defaultScreen, params: {} }
          : resolveInitialRoute(defaultScreen);
        setActiveScreen(nextRoute.screen);
        setActiveRoute(nextRoute);
      }
    }
  }

  // Clear previous user's sessionStorage drafts and reset URL on voluntary sign-out or direct user switch.
  // Involuntary expiry keeps the expiring user's drafts and URL intact for same-user re-authentication.
  // Explicit active-session conflict sign-out preserves the pending public route URL.
  const prevUserIdRef = useRef<string | null>(nextUserId);
  useEffect(() => {
    const prevUserId = prevUserIdRef.current;
    if (prevUserId !== null && prevUserId !== nextUserId) {
      const isInvoluntaryExpiry = nextUserId === null && sessionEndKind === 'involuntary';
      if (!isInvoluntaryExpiry) {
        clearAllPolicyDrafts(prevUserId);
        clearAllWizardStates(prevUserId);
        const keepPublicRouteUrl = nextUserId === null && publicRoute !== null;
        if (!keepPublicRouteUrl) {
          const nextUrl =
            nextUserId === null
              ? initialScreen
                ? serializeRoute({ screen: initialScreen, params: {} })
                : '/'
              : serializeRoute({ screen: defaultScreen, params: {} } satisfies AppRoute);
          const currentUrl = `${window.location.pathname}${window.location.search}`;
          if (nextUrl !== currentUrl) {
            replaceIndexedHistoryState(nextUrl);
          }
        }
      }
    }
    prevUserIdRef.current = nextUserId;
  }, [nextUserId, initialScreen, defaultScreen, sessionEndKind, publicRoute]);

  const activeNav = getScreenMeta(activeScreen);
  useDocumentTitle(user ? activeNav.label : null);

  const publicViewLabel =
    publicRoute?.kind === 'invite'
      ? 'Activate account'
      : publicRoute?.kind === 'password-reset'
        ? 'Reset password'
        : publicRoute?.kind === 'oidc-callback'
          ? 'Single Sign-On'
          : 'Sign in';
  const currentView = user ? activeNav.label : publicViewLabel;
  const prevViewRef = useRef<string | null>(null);
  const prevAuthenticatedRef = useRef<boolean>(Boolean(user));
  useEffect(() => {
    if (prevViewRef.current !== null && prevViewRef.current !== currentView) {
      if (user) {
        announce(`Navigated to ${activeNav.label}`);
      } else if (prevAuthenticatedRef.current) {
        announce(
          publicRoute?.kind === 'invite'
            ? 'Signed out. Activate your unbak account'
            : publicRoute?.kind === 'password-reset'
              ? 'Signed out. Reset your password'
              : publicRoute?.kind === 'oidc-callback'
                ? 'Signed out. Completing Single Sign-On'
                : 'Signed out. Sign in to unbak',
        );
      } else {
        announce(`Navigated to ${publicViewLabel}`);
      }
    }
    prevViewRef.current = currentView;
    prevAuthenticatedRef.current = Boolean(user);
  }, [announce, currentView, user, activeNav.label, publicViewLabel, publicRoute]);

  useEffect(() => {
    return () => {
      AuthenticatedWorkspace.resetIfFailed();
    };
  }, [nextUserId]);

  const publicRouteKind = publicRoute?.kind ?? null;
  const publicRouteKey =
    publicRoute === null
      ? null
      : publicRoute.kind === 'oidc-callback'
        ? `${publicRoute.code ?? ''}:${publicRoute.error ?? ''}`
        : publicRoute.token;
  useEffect(() => {
    return () => {
      if (nextUserId === null) {
        if (publicRouteKind === 'invite') {
          InviteActivationScreen.resetIfFailed();
        } else if (publicRouteKind === 'password-reset') {
          PasswordResetScreen.resetIfFailed();
        } else if (publicRouteKind === 'oidc-callback') {
          OidcCallbackScreen.resetIfFailed();
        } else {
          LoginScreen.resetIfFailed();
        }
      }
    };
  }, [publicRouteKind, publicRouteKey, nextUserId]);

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
            <InviteActivationScreen
              token={publicRoute.token}
              onBackToSignIn={handleBackToSignIn}
              onActivated={handleInviteActivated}
            />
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
    if (publicRoute?.kind === 'oidc-callback') {
      return (
        <ErrorBoundary
          key={`oidc-callback:${publicRoute.code ?? ''}:${publicRoute.errorCode ?? ''}:${publicRoute.error ?? ''}`}
          fullScreen
          title="Unable to complete Single Sign-On."
          description="This screen could not be loaded. Click Try again to retry."
          onReset={() => {
            OidcCallbackScreen.reset();
          }}
        >
          <Suspense fallback={<ScreenLoadingFallback />}>
            <OidcCallbackScreen
              code={publicRoute.code}
              returnTo={publicRoute.returnTo}
              errorCode={publicRoute.errorCode}
              error={publicRoute.error}
              onBackToSignIn={handleBackToSignIn}
              onExchanged={handleInviteActivated}
            />
          </Suspense>
        </ErrorBoundary>
      );
    }
    return (
      <ErrorBoundary
        key="login"
        fullScreen
        title="Unable to load sign in."
        description="This screen could not be loaded. Click Try again to retry."
        onReset={() => {
          LoginScreen.reset();
        }}
      >
        <Suspense fallback={<ScreenLoadingFallback />}>
          <LoginScreen
            preservedRoute={
              sessionEndKind === 'involuntary' ? (expiredSession?.route ?? null) : null
            }
            focusHeadingOnMount={focusSignInHeading}
          />
        </Suspense>
      </ErrorBoundary>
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
          onActiveRouteChange={setActiveRoute}
          publicRoute={publicRoute}
          onStaySignedIn={handleStaySignedIn}
          onSignOutAndContinue={handleSignOutAndContinue}
        />
      </Suspense>
    </ErrorBoundary>
  );
}
