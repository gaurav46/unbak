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

interface SessionContextValue {
  user: UserProfile | null;
  /** Monotonic counter incremented when the active bearer token is rotated (e.g. password change). */
  tokenVersion: number;
  /** True when the signed-in user holds any of the given role slugs (the server still enforces it). */
  hasAnyRole: (...roles: string[]) => boolean;
  /** True when the signed-in user's server-resolved effective permissions include `permission`. */
  hasPermission: (permission: Permission) => boolean;
  /** True when the signed-in user holds at least one of `permissions`. */
  hasAnyPermission: (...permissions: Permission[]) => boolean;
  login: (username: string, password: string) => Promise<UserProfile>;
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
  /** Set when the server rejected the session (401), so the login screen can explain why. */
  sessionEndedReason: string | null;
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
    return initialSession.user;
  });
  const [tokenVersion, setTokenVersion] = useState(0);
  const [sessionEndedReason, setSessionEndedReason] = useState<string | null>(null);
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
      setBearerToken(null);
      setUser(null);
      setSessionEndedReason(reason);
      clearAllPolicyDrafts();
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

  const login = useCallback(
    async (username: string, password: string) => {
      const [initialPqcKeys, { encapsulateChallengedPassword }] = await Promise.all([
        apiCall('get', '/crypto/pqc-keys'),
        import('../lib/pqcKem'),
      ]);
      let pqcKeys = initialPqcKeys;
      let challengeRes = await apiCall('post', '/crypto/pqc-challenge');
      if (pqcKeys.credential_kem.key_id !== challengeRes.key_id) {
        pqcKeys = await apiCall('get', '/crypto/pqc-keys');
        if (pqcKeys.credential_kem.key_id !== challengeRes.key_id) {
          challengeRes = await apiCall('post', '/crypto/pqc-challenge');
        }
      }
      const pqcEncryptedPassword = await encapsulateChallengedPassword(
        pqcKeys.credential_kem,
        `auth.login:${username}`,
        challengeRes.challenge,
        password,
      );
      const response: LoginResponse = await apiCall('post', '/auth/login', {
        body: {
          username,
          pqc_encrypted_password: pqcEncryptedPassword,
        },
      });
      queryClient.clear();
      clearOtherUserPolicyDrafts(response.user.id);
      setBearerToken(response.access_token);
      setSessionEndedReason(null);
      setUser(response.user);
      setTokenVersion((v) => v + 1);
      return response.user;
    },
    [queryClient],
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
      const [initialPqcKeys, { encapsulateChallengedPassword }] = await Promise.all([
        apiCall('get', '/crypto/pqc-keys'),
        import('../lib/pqcKem'),
      ]);
      let pqcKeys = initialPqcKeys;
      let [currentChallenge, newChallenge] = await Promise.all([
        apiCall('post', '/crypto/pqc-challenge'),
        apiCall('post', '/crypto/pqc-challenge'),
      ]);
      if (
        pqcKeys.credential_kem.key_id !== currentChallenge.key_id ||
        pqcKeys.credential_kem.key_id !== newChallenge.key_id
      ) {
        pqcKeys = await apiCall('get', '/crypto/pqc-keys');
        if (pqcKeys.credential_kem.key_id !== currentChallenge.key_id) {
          currentChallenge = await apiCall('post', '/crypto/pqc-challenge');
        }
        if (pqcKeys.credential_kem.key_id !== newChallenge.key_id) {
          newChallenge = await apiCall('post', '/crypto/pqc-challenge');
        }
      }

      const [pqcEncryptedCurrentPassword, pqcEncryptedNewPassword] = await Promise.all([
        encapsulateChallengedPassword(
          pqcKeys.credential_kem,
          `auth.change-password.current:${user.id}`,
          currentChallenge.challenge,
          currentPassword,
        ),
        encapsulateChallengedPassword(
          pqcKeys.credential_kem,
          `auth.change-password.new:${user.id}`,
          newChallenge.challenge,
          newPassword,
        ),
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
        setUser(response.user);
        setTokenVersion((v) => v + 1);
        void queryClient.invalidateQueries({ queryKey: ['auth', 'tokens'] });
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

  const applyLiveProfileUpdate = useCallback((updated: UserProfile) => {
    setUser((prev) => (prev && prev.id === updated.id ? updated : prev));
  }, []);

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
      hasAnyRole,
      hasPermission,
      hasAnyPermission,
      login,
      changePassword,
      logout,
      applyLiveProfileUpdate,
      revokeSession,
      sessionEndedReason,
    }),
    [
      user,
      tokenVersion,
      hasAnyRole,
      hasPermission,
      hasAnyPermission,
      login,
      changePassword,
      logout,
      applyLiveProfileUpdate,
      revokeSession,
      sessionEndedReason,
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
