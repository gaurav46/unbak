import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  ApiClientError,
  apiCall,
  getBearerToken,
  setActiveWorkspaceId,
  setBearerToken,
  setUnauthorizedListener,
} from '../api/client';
import type {
  ChangePasswordResponse,
  LoginResponse,
  Permission,
  Role,
  UserProfile,
} from '../api/types';
import { clearAllWizardStates } from '../lib/pipelineSetupWizard';
import { clearAllPolicyDrafts, clearOtherUserPolicyDrafts } from '../lib/policyDraftStorage';

const ROLE_LABELS: Record<Role, string> = {
  viewer: 'Viewer',
  data_steward: 'Data Steward',
  approver: 'Approver',
  operator: 'Operator',
  admin: 'Admin',
};

/** Format any built-in or custom role slug (`compliance_auditor` -> `Compliance Auditor`). */
export function formatRoleLabel(role: string): string {
  if (role in ROLE_LABELS) return ROLE_LABELS[role as Role];
  return role
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(' ');
}

export interface Session {
  accessToken: string;
  user: UserProfile;
}

export type SessionEndKind = 'voluntary' | 'involuntary';

interface SessionContextValue {
  user: UserProfile | null;
  /** Monotonic counter incremented when the active bearer token is rotated (e.g. password change). */
  tokenVersion: number;
  /** Active workspace ID sent on API requests via `X-Unbak-Workspace`. */
  activeWorkspaceId: string | null;
  /** Monotonic counter incremented whenever the user switches workspaces. */
  workspaceVersion: number;
  /** True while a workspace switch is refreshing `/auth/me`. */
  isSwitchingWorkspace: boolean;
  /** Switch the active workspace, clearing cached queries and reloading effective permissions. */
  switchWorkspace: (workspaceId: string) => Promise<void>;
  /** True when the signed-in user is an instance-level platform administrator. */
  isPlatformAdmin: boolean;
  /** True when the signed-in user holds any of the given role slugs (the server still enforces it). */
  hasAnyRole: (...roles: string[]) => boolean;
  /** True when the signed-in user's server-resolved effective permissions include `permission`. */
  hasPermission: (permission: Permission) => boolean;
  /** True when the signed-in user holds at least one of `permissions`. */
  hasAnyPermission: (...permissions: Permission[]) => boolean;
  login: (username: string, password: string) => Promise<UserProfile>;
  /** Adopt a freshly issued LoginResponse (e.g. from self-service invitation activation). */
  activateSession: (response: LoginResponse) => UserProfile;
  /** Rotate the signed-in user's own local password using ML-KEM-768 and keep this tab signed in. */
  changePassword: (
    currentPassword: string,
    newPassword: string,
    options?: { revokeApiTokens?: boolean },
  ) => Promise<ChangePasswordResponse>;
  logout: () => void;
  /** Apply a live server-pushed profile update (new roles/permissions) without signing out. */
  applyLiveProfileUpdate: (updated: UserProfile) => void;
  /** Immediately terminate the active session (e.g. server WebSocket `session_revoked` / `4401`). */
  revokeSession: (reason: string) => void;
  /** True when the active workspace became inaccessible and the user needs to choose another workspace. */
  workspaceAccessRevoked: boolean;
  /** Clear an inaccessible active workspace and refetch accessible workspaces without signing out. */
  handleWorkspaceAccessRevoked: (reason?: string) => void;
  /** Set when the server rejected the session (401), so the login screen can explain why. */
  sessionEndedReason: string | null;
  /** Distinguishes voluntary sign-out from involuntary 401 expiry or revocation. */
  sessionEndKind: SessionEndKind | null;
  /** ID of the last signed-in user (retained across involuntary expiry for same-user restore). */
  lastSignedInUserId: string | null;
  /** Username of the last signed-in user (retained across involuntary expiry for re-auth context). */
  lastSignedInUsername: string | null;
  /** Active workspace ID of the last signed-in user (retained across involuntary expiry). */
  lastSignedInWorkspaceId: string | null;
}

const SessionContext = createContext<SessionContextValue | null>(null);

interface SessionProviderProps {
  /** Pre-authenticated session (tests only). */
  initialSession?: Session;
  children: ReactNode;
}

export function SessionProvider({ initialSession, children }: SessionProviderProps) {
  const queryClient = useQueryClient();
  const [user, setUser] = useState<UserProfile | null>(() => {
    if (!initialSession) return null;
    setBearerToken(initialSession.accessToken);
    setActiveWorkspaceId(initialSession.user.active_workspace_id ?? null);
    return initialSession.user;
  });
  const [tokenVersion, setTokenVersion] = useState(0);
  const [activeWorkspaceId, setActiveWorkspaceIdState] = useState<string | null>(
    () => initialSession?.user.active_workspace_id ?? null,
  );
  const [workspaceVersion, setWorkspaceVersion] = useState(0);
  const [isSwitchingWorkspace, setIsSwitchingWorkspace] = useState(false);
  const [workspaceAccessRevoked, setWorkspaceAccessRevoked] = useState(false);
  const [sessionEndedReason, setSessionEndedReason] = useState<string | null>(null);
  const [sessionEndKind, setSessionEndKind] = useState<SessionEndKind | null>(null);
  const [lastSignedInUser, setLastSignedInUser] = useState<{
    id: string;
    username: string;
    workspaceId: string | null;
  } | null>(() =>
    initialSession
      ? {
          id: initialSession.user.id,
          username: initialSession.user.username,
          workspaceId: initialSession.user.active_workspace_id ?? null,
        }
      : null,
  );
  const suppressRevocationRef = useRef(false);
  const suppressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearSuppressTimer = useCallback(() => {
    if (suppressTimerRef.current !== null) {
      clearTimeout(suppressTimerRef.current);
      suppressTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearSuppressTimer(), [clearSuppressTimer]);

  const endSession = useCallback(
    (reason: string | null) => {
      clearSuppressTimer();
      suppressRevocationRef.current = false;
      const endKind: SessionEndKind = reason === null ? 'voluntary' : 'involuntary';
      setBearerToken(null);
      setActiveWorkspaceId(null);
      setActiveWorkspaceIdState(null);
      setWorkspaceAccessRevoked(false);
      setUser(null);
      setSessionEndedReason(reason);
      setSessionEndKind(endKind);
      if (endKind === 'voluntary') {
        setLastSignedInUser(null);
        clearAllPolicyDrafts();
        clearAllWizardStates();
      }
      // Drop every cached response so nothing from this session is shown to the next one.
      queryClient.clear();
    },
    [clearSuppressTimer, queryClient],
  );

  useEffect(() => {
    setUnauthorizedListener(() =>
      endSession('Your session expired or was revoked. Sign in again.'),
    );
    return () => setUnauthorizedListener(null);
  }, [endSession]);

  const activateSession = useCallback(
    (response: LoginResponse): UserProfile => {
      queryClient.clear();
      clearOtherUserPolicyDrafts(response.user.id);
      setBearerToken(response.access_token);
      const nextWorkspaceId = response.user.active_workspace_id ?? null;
      setActiveWorkspaceId(nextWorkspaceId);
      setActiveWorkspaceIdState(nextWorkspaceId);
      setWorkspaceAccessRevoked(false);
      setSessionEndedReason(null);
      setSessionEndKind(null);
      setLastSignedInUser({
        id: response.user.id,
        username: response.user.username,
        workspaceId: nextWorkspaceId,
      });
      setUser(response.user);
      setTokenVersion((v) => v + 1);
      return response.user;
    },
    [queryClient],
  );

  const login = useCallback(
    async (username: string, password: string) => {
      const { sealChallengedPassword } = await import('../lib/pqcChallenge');
      const pqcEncryptedPassword = await sealChallengedPassword({
        aadPrefix: `auth.login:${username}`,
        plaintext: password,
      });
      const response: LoginResponse = await apiCall('post', '/auth/login', {
        body: {
          username,
          pqc_encrypted_password: pqcEncryptedPassword,
        },
      });
      return activateSession(response);
    },
    [activateSession],
  );

  const changePassword = useCallback(
    async (
      currentPassword: string,
      newPassword: string,
      options?: { revokeApiTokens?: boolean },
    ): Promise<ChangePasswordResponse> => {
      if (!user) {
        throw new Error('You must be signed in to change your password.');
      }
      const { sealChallengedPasswords } = await import('../lib/pqcChallenge');
      const [pqcEncryptedCurrentPassword, pqcEncryptedNewPassword] = await sealChallengedPasswords([
        { aadPrefix: `auth.change-password.current:${user.id}`, plaintext: currentPassword },
        { aadPrefix: `auth.change-password.new:${user.id}`, plaintext: newPassword },
      ]);

      clearSuppressTimer();
      suppressRevocationRef.current = true;
      try {
        const response = await apiCall('post', '/auth/change-password', {
          body: {
            pqc_encrypted_current_password: pqcEncryptedCurrentPassword,
            pqc_encrypted_new_password: pqcEncryptedNewPassword,
            revoke_api_tokens: Boolean(options?.revokeApiTokens),
          },
          skipUnauthorizedHandler: true,
        });
        setBearerToken(response.access_token);
        if (response.user.active_workspace_id === null) {
          setActiveWorkspaceId(null);
          setActiveWorkspaceIdState(null);
          setWorkspaceAccessRevoked(true);
          void queryClient.cancelQueries({
            predicate: (query) => query.queryKey[0] !== 'workspaces',
          });
          queryClient.removeQueries({
            predicate: (query) => query.queryKey[0] !== 'workspaces',
          });
          void queryClient.invalidateQueries({ queryKey: ['workspaces'] });
        } else if (response.user.active_workspace_id !== undefined) {
          setActiveWorkspaceId(response.user.active_workspace_id);
          setActiveWorkspaceIdState(response.user.active_workspace_id);
          setWorkspaceAccessRevoked(false);
        }
        setUser(response.user);
        setTokenVersion((v) => v + 1);
        if (response.user.active_workspace_id !== null) {
          void queryClient.invalidateQueries({ queryKey: ['auth', 'tokens'] });
          void queryClient.invalidateQueries({ queryKey: ['auth', 'sessions'] });
          void queryClient.invalidateQueries({ queryKey: ['users'] });
          void queryClient.invalidateQueries({ queryKey: ['audit'] });
        }
        suppressTimerRef.current = setTimeout(() => {
          suppressRevocationRef.current = false;
          suppressTimerRef.current = null;
        }, 500);
        return response;
      } catch (err) {
        suppressRevocationRef.current = false;
        if (
          err instanceof ApiClientError &&
          err.status === 401 &&
          !err.message.toLowerCase().includes('current password')
        ) {
          endSession('Your session expired or was revoked. Sign in again.');
        }
        throw err;
      }
    },
    [clearSuppressTimer, endSession, queryClient, user],
  );

  const logout = useCallback(() => {
    const token = getBearerToken();
    if (token) {
      void apiCall('post', '/auth/logout', {
        bearerTokenOverride: token,
        skipUnauthorizedHandler: true,
      }).catch(() => {});
    }
    endSession(null);
  }, [endSession]);

  const revokeSession = useCallback(
    (reason: string) => {
      if (suppressRevocationRef.current) return;
      endSession(reason);
    },
    [endSession],
  );

  const handleWorkspaceAccessRevoked = useCallback(() => {
    setActiveWorkspaceId(null);
    setActiveWorkspaceIdState(null);
    setWorkspaceAccessRevoked(true);
    setUser((prev) =>
      prev
        ? {
            ...prev,
            active_workspace_id: null,
            roles: prev.is_platform_admin ? prev.roles : [],
            permissions: prev.is_platform_admin ? prev.permissions : [],
          }
        : prev,
    );
    queryClient.removeQueries({
      predicate: (query) => query.queryKey[0] !== 'workspaces',
    });
    void queryClient.cancelQueries({
      predicate: (query) => query.queryKey[0] !== 'workspaces',
    });
    void queryClient.invalidateQueries({ queryKey: ['workspaces'] });
  }, [queryClient]);

  const applyLiveProfileUpdate = useCallback((updated: UserProfile) => {
    setUser((prev) => (prev && prev.id === updated.id ? updated : prev));
  }, []);

  const switchWorkspace = useCallback(
    async (workspaceId: string) => {
      if (!user || workspaceId === activeWorkspaceId) return;
      const previousWorkspaceId = activeWorkspaceId;
      setIsSwitchingWorkspace(true);
      setActiveWorkspaceId(workspaceId);
      setActiveWorkspaceIdState(workspaceId);
      queryClient.clear();
      try {
        const refreshed = await apiCall('get', '/auth/me');
        const resolvedId = refreshed.active_workspace_id ?? workspaceId;
        setActiveWorkspaceId(resolvedId);
        setActiveWorkspaceIdState(resolvedId);
        setWorkspaceAccessRevoked(false);
        setLastSignedInUser({
          id: refreshed.id,
          username: refreshed.username,
          workspaceId: resolvedId,
        });
        setUser(refreshed);
        setWorkspaceVersion((v) => v + 1);
      } catch (err) {
        setActiveWorkspaceId(previousWorkspaceId);
        setActiveWorkspaceIdState(previousWorkspaceId);
        queryClient.clear();
        throw err;
      } finally {
        setIsSwitchingWorkspace(false);
      }
    },
    [activeWorkspaceId, queryClient, user],
  );

  const isPlatformAdmin = Boolean(user?.is_platform_admin);

  const hasAnyRole = useCallback(
    (...roles: string[]) => Boolean(user && roles.some((role) => user.roles.includes(role))),
    [user],
  );

  const hasPermission = useCallback(
    (permission: Permission) => Boolean(user && user.permissions.includes(permission)),
    [user],
  );

  const hasAnyPermission = useCallback(
    (...permissions: Permission[]) =>
      Boolean(user && permissions.some((perm) => user.permissions.includes(perm))),
    [user],
  );

  const value = useMemo(
    () => ({
      user,
      tokenVersion,
      activeWorkspaceId,
      workspaceVersion,
      isSwitchingWorkspace,
      switchWorkspace,
      isPlatformAdmin,
      hasAnyRole,
      hasPermission,
      hasAnyPermission,
      login,
      activateSession,
      changePassword,
      logout,
      applyLiveProfileUpdate,
      revokeSession,
      workspaceAccessRevoked,
      handleWorkspaceAccessRevoked,
      sessionEndedReason,
      sessionEndKind,
      lastSignedInUserId: lastSignedInUser?.id ?? null,
      lastSignedInUsername: lastSignedInUser?.username ?? null,
      lastSignedInWorkspaceId: lastSignedInUser?.workspaceId ?? null,
    }),
    [
      user,
      tokenVersion,
      activeWorkspaceId,
      workspaceVersion,
      isSwitchingWorkspace,
      switchWorkspace,
      isPlatformAdmin,
      hasAnyRole,
      hasPermission,
      hasAnyPermission,
      login,
      activateSession,
      changePassword,
      logout,
      applyLiveProfileUpdate,
      revokeSession,
      workspaceAccessRevoked,
      handleWorkspaceAccessRevoked,
      sessionEndedReason,
      sessionEndKind,
      lastSignedInUser,
    ],
  );

  return <SessionContext value={value}>{children}</SessionContext>;
}

export function useOptionalSession(): SessionContextValue | null {
  return useContext(SessionContext);
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) {
    throw new Error('useSession must be used inside SessionProvider');
  }
  return ctx;
}

/** The signed-in user. Only call this below the login gate in `App`. */
export function useCurrentUser(): UserProfile {
  const { user } = useSession();
  if (!user) {
    throw new Error('useCurrentUser called without a signed-in user');
  }
  return user;
}
