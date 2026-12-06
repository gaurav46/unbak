import type { ApiError, Role, SessionUser } from './types';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
  }
}

export const ROLE_PERSONAS: Record<Role, SessionUser> = {
  Viewer: {
    id: 'usr-viewer-01',
    username: 'pat.viewer',
    display_name: 'Pat Rivera',
    role: 'Viewer',
  },
  DataSteward: {
    id: 'usr-steward-01',
    username: 'alex.steward',
    display_name: 'Alex Chen',
    role: 'DataSteward',
  },
  Approver: {
    id: 'usr-approver-01',
    username: 'morgan.approver',
    display_name: 'Morgan Patel',
    role: 'Approver',
  },
  Operator: {
    id: 'usr-operator-01',
    username: 'riley.operator',
    display_name: 'Riley Brooks',
    role: 'Operator',
  },
  Admin: {
    id: 'usr-admin-01',
    username: 'casey.admin',
    display_name: 'Casey Morales',
    role: 'Admin',
  },
};

let activeSession: SessionUser = ROLE_PERSONAS.DataSteward;

export function setApiSessionUser(user: SessionUser): void {
  activeSession = user;
}

export function getApiSessionUser(): SessionUser {
  return activeSession;
}

export async function apiRequest<TResponse>(
  path: string,
  init: RequestInit = {},
): Promise<TResponse> {
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (import.meta.env.DEV || import.meta.env.MODE === 'test') {
    headers.set('X-Unbak-Role', activeSession.role);
    headers.set('X-Unbak-User', activeSession.username);
  }

  const response = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    headers,
  });

  if (!response.ok) {
    let errorBody: ApiError | null = null;
    try {
      errorBody = (await response.json()) as ApiError;
    } catch {
      errorBody = null;
    }
    throw new ApiClientError(
      response.status,
      errorBody?.code ?? 'HTTP_ERROR',
      errorBody?.message ?? `Request failed with status ${response.status}`,
    );
  }

  return (await response.json()) as TResponse;
}
