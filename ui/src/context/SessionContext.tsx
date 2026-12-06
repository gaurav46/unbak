import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ROLE_PERSONAS, setApiSessionUser } from '../api/client';
import type { Role, SessionUser } from '../api/types';

export const ALL_ROLES: readonly Role[] = [
  'Viewer',
  'DataSteward',
  'Approver',
  'Operator',
  'Admin',
] as const;

interface SessionContextValue {
  user: SessionUser;
  setRole: (role: Role) => void;
}

const SessionContext = createContext<SessionContextValue | null>(null);

interface SessionProviderProps {
  initialRole?: Role;
  children: ReactNode;
}

export function SessionProvider({ initialRole = 'DataSteward', children }: SessionProviderProps) {
  const queryClient = useQueryClient();
  const [user, setUser] = useState<SessionUser>(() => {
    const persona = ROLE_PERSONAS[initialRole];
    setApiSessionUser(persona);
    return persona;
  });

  const setRole = useCallback(
    (role: Role) => {
      const next = ROLE_PERSONAS[role];
      setApiSessionUser(next);
      setUser(next);
      void queryClient.invalidateQueries({ queryKey: ['approvals'] });
      void queryClient.invalidateQueries({ queryKey: ['auth'] });
    },
    [queryClient],
  );

  const value = useMemo(() => ({ user, setRole }), [user, setRole]);

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) {
    throw new Error('useSession must be used inside SessionProvider');
  }
  return ctx;
}
