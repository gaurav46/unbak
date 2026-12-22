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

const AuthenticatedWorkspace = lazyWithRetry(
  () => import('./AuthenticatedWorkspace').then((m) => ({ default: m.AuthenticatedWorkspace })),
  { id: 'workspace' },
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
  const { user } = useSession();
  const announce = useLiveAnnounce();
  const defaultScreen: ScreenId =
    initialScreen ?? (user ? resolveDefaultScreen(user.permissions) : 'connections');
  const [activeScreen, setActiveScreen] = useState<ScreenId>(
    () => resolveInitialRoute(defaultScreen).screen,
  );

  const nextUserId = user?.id ?? null;
  const [trackedUserId, setTrackedUserId] = useState<string | null>(nextUserId);
  const [hasSignedOutOrSwitched, setHasSignedOutOrSwitched] = useState<boolean>(false);
  if (trackedUserId !== nextUserId) {
    const leavingSignedInSession = trackedUserId !== null;
    setTrackedUserId(nextUserId);
    if (leavingSignedInSession) {
      setHasSignedOutOrSwitched(true);
      setActiveScreen(defaultScreen);
    } else if (nextUserId !== null) {
      setActiveScreen(
        hasSignedOutOrSwitched ? defaultScreen : resolveInitialRoute(defaultScreen).screen,
      );
    }
  }

  // Clear previous user's sessionStorage drafts and reset URL on sign-out or user switch.
  const prevUserIdRef = useRef<string | null>(nextUserId);
  useEffect(() => {
    const prevUserId = prevUserIdRef.current;
    if (prevUserId !== null && prevUserId !== nextUserId) {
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
    prevUserIdRef.current = nextUserId;
  }, [nextUserId, initialScreen, defaultScreen]);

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

  if (!user) {
    return <LoginScreen />;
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
