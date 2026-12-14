import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { apiCall, setBearerToken, setUnauthorizedListener } from '../api/client';
import type { LoginResponse, Permission, Role, UserProfile } from '../api/types';
import { clearAllPolicyDrafts, clearOtherUserPolicyDrafts } from '../lib/policyDraftStorage';

export const ROLE_LABELS: Record<Role, string> = {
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
  /** True when the signed-in user holds any of the given role slugs (the server still enforces it). */
  hasAnyRole: (...roles: string[]) => boolean;
  /** True when the signed-in user's server-resolved effective permissions include `permission`. */
  hasPermission: (permission: Permission) => boolean;
  /** True when the signed-in user holds at least one of `permissions`. */
  hasAnyPermission: (...permissions: Permission[]) => boolean;
  login: (username: string, password: string) => Promise<UserProfile>;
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
  const [sessionEndedReason, setSessionEndedReason] = useState<string | null>(null);

  const endSession = useCallback(
    (reason: string | null) => {
      setBearerToken(null);
      setUser(null);
      setSessionEndedReason(reason);
      clearAllPolicyDrafts();
      // Drop every cached response so nothing from this session is shown to the next one.
      queryClient.clear();
    },
    [queryClient],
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
      return response.user;
    },
    [queryClient],
  );

  const logout = useCallback(() => endSession(null), [endSession]);

  const revokeSession = useCallback((reason: string) => endSession(reason), [endSession]);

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
      hasAnyRole,
      hasPermission,
      hasAnyPermission,
      login,
      logout,
      applyLiveProfileUpdate,
      revokeSession,
      sessionEndedReason,
    }),
    [
      user,
      hasAnyRole,
      hasPermission,
      hasAnyPermission,
      login,
      logout,
      applyLiveProfileUpdate,
      revokeSession,
      sessionEndedReason,
    ],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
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
