import { useMutation, useQuery } from '@tanstack/react-query';
import { queryRetryDelay, shouldRetryQuery } from '../lib/queryRetry';
import { apiCall, buildApiUrl } from './client';
import type {
  AcceptInvitationRequest,
  ConfirmPasswordResetRequest,
  OidcExchangeRequest,
  RequestPasswordResetRequest,
  SignupRequest,
} from './types';

export function formatSsoSignInLabel(providerLabel?: string | null): string {
  const trimmed = providerLabel?.trim();
  return trimmed ? `Sign in with SSO (${trimmed})` : 'Sign in with SSO';
}

export function buildSsoAuthorizeUrl(returnTo?: string): string {
  return buildApiUrl(
    '/auth/oidc/authorize',
    undefined,
    returnTo ? { return_to: returnTo } : undefined,
  );
}

export function useOidcStatus(enabled = true) {
  return useQuery({
    queryKey: ['auth', 'oidc', 'status'],
    enabled,
    retry: shouldRetryQuery,
    retryDelay: queryRetryDelay,
    refetchOnWindowFocus: true,
    queryFn: ({ signal }) =>
      apiCall('get', '/auth/oidc/status', {
        signal,
        skipUnauthorizedHandler: true,
      }),
  });
}

export function useExchangeOidcCode() {
  return useMutation({
    mutationFn: (body: OidcExchangeRequest) =>
      apiCall('post', '/auth/oidc/exchange', {
        body,
        skipUnauthorizedHandler: true,
      }),
  });
}

export function useSignupStatus(enabled = true) {
  return useQuery({
    queryKey: ['auth', 'signup', 'status'],
    enabled,
    retry: shouldRetryQuery,
    retryDelay: queryRetryDelay,
    refetchOnWindowFocus: true,
    queryFn: ({ signal }) =>
      apiCall('get', '/auth/signup/status', {
        signal,
        skipUnauthorizedHandler: true,
      }),
  });
}

export function useSignup() {
  return useMutation({
    mutationFn: (body: SignupRequest) =>
      apiCall('post', '/auth/signup', {
        body,
        skipUnauthorizedHandler: true,
      }),
  });
}

export function useValidateInvitation(token: string, enabled = true) {
  return useQuery({
    queryKey: ['invitations', 'validate', token],
    enabled: enabled && token.length > 0,
    queryFn: ({ signal }) =>
      apiCall('get', '/invitations/{token}', {
        path: { token },
        signal,
        skipUnauthorizedHandler: true,
      }),
  });
}

export function useAcceptInvitation() {
  return useMutation({
    mutationFn: ({ token, body }: { token: string; body: AcceptInvitationRequest }) =>
      apiCall('post', '/invitations/{token}/accept', {
        path: { token },
        body,
        skipUnauthorizedHandler: true,
      }),
  });
}

export function usePasswordResetStatus(enabled = true) {
  return useQuery({
    queryKey: ['auth', 'password-reset', 'status'],
    enabled,
    retry: false,
    queryFn: ({ signal }) =>
      apiCall('get', '/auth/password-reset/status', {
        signal,
        skipUnauthorizedHandler: true,
      }),
  });
}

export function useRequestPasswordReset() {
  return useMutation({
    mutationFn: (body: RequestPasswordResetRequest) =>
      apiCall('post', '/auth/password-reset/request', {
        body,
        skipUnauthorizedHandler: true,
      }),
  });
}

export function useValidatePasswordReset(token: string, enabled = true) {
  return useQuery({
    queryKey: ['auth', 'password-reset', 'validate', token],
    enabled: enabled && token.length > 0,
    queryFn: ({ signal }) =>
      apiCall('get', '/auth/password-reset/{token}', {
        path: { token },
        signal,
        skipUnauthorizedHandler: true,
      }),
  });
}

export function useConfirmPasswordReset() {
  return useMutation({
    mutationFn: ({ token, body }: { token: string; body: ConfirmPasswordResetRequest }) =>
      apiCall('post', '/auth/password-reset/{token}/confirm', {
        path: { token },
        body,
        skipUnauthorizedHandler: true,
      }),
  });
}
