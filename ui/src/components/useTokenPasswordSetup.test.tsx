import { act, renderHook } from '@testing-library/react';
import type { SubmitEvent } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PqcKeySummary } from '../api/types';
import type { PqcChallengedEnvelope } from '../lib/pqcCommon';

const mockRefetchPqcKeys = vi.fn<() => Promise<unknown>>();

const mockUsePqcKeys = vi.fn<
  (options?: { refetchOnWindowFocus?: boolean; retry?: boolean | number }) => {
    data?: {
      credential_kem?: PqcKeySummary;
    };
    isError: boolean;
    error: unknown;
    isFetching: boolean;
    refetch: () => Promise<unknown>;
  }
>();
const mockIsWebCryptoAvailable = vi.fn<() => boolean>();
const mockSealChallengedPassword =
  vi.fn<(entry: { aadPrefix: string; plaintext: string }) => Promise<PqcChallengedEnvelope>>();
const mockFocusFieldById = vi.fn<(id: string) => void>();

vi.mock('../api/pqcKeys', () => ({
  usePqcKeys: (options?: { refetchOnWindowFocus?: boolean; retry?: boolean | number }) =>
    mockUsePqcKeys(options),
}));

vi.mock('../lib/pqcCommon', () => ({
  isWebCryptoAvailable: () => mockIsWebCryptoAvailable(),
}));

vi.mock('../lib/pqcChallenge', () => ({
  sealChallengedPassword: (entry: { aadPrefix: string; plaintext: string }) =>
    mockSealChallengedPassword(entry),
}));

vi.mock('./FormControls', () => ({
  focusFieldById: (id: string) => mockFocusFieldById(id),
}));

import { useTokenPasswordSetup, type UseTokenPasswordSetupOptions } from './useTokenPasswordSetup';

const MOCK_KEM_KEY: PqcKeySummary = {
  key_id: 'kem-key-1',
  algorithm: 'ML-KEM-768',
  public_key_b64: 'cHVi',
  fingerprint_sha256: '0123456789abcdef0123456789abcdef',
  active: true,
  created_at: '2026-01-01T00:00:00Z',
  purpose: 'credential_kem',
  standard: 'FIPS-203',
};

const MOCK_ENVELOPE: PqcChallengedEnvelope = {
  algorithm: 'ML-KEM-768+AES-256-GCM',
  key_id: 'kem-key-1',
  challenge: 'challenge-token',
  kem_ciphertext_b64: 'Y2lwaGVydGV4dA==',
  nonce_b64: 'bm9uY2U=',
  ciphertext_b64: 'c2VhbGVk',
};

function fakeSubmitEvent(): SubmitEvent<HTMLFormElement> {
  return { preventDefault: vi.fn() } as unknown as SubmitEvent<HTMLFormElement>;
}

function defaultOptions(
  overrides: Partial<UseTokenPasswordSetupOptions> = {},
): UseTokenPasswordSetupOptions {
  return {
    passwordFieldId: 'test-password',
    confirmPasswordFieldId: 'test-confirm-password',
    isTokenReady: true,
    getAadPrefix: () => 'auth.invite.accept:inv-123',
    onSubmitSealedPassword: vi.fn().mockResolvedValue(undefined),
    fallbackErrorMessage: 'Unable to complete password setup.',
    resetPendingOnSuccess: true,
    ...overrides,
  };
}

describe('useTokenPasswordSetup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsWebCryptoAvailable.mockReturnValue(true);
    mockRefetchPqcKeys.mockResolvedValue({});
    mockUsePqcKeys.mockReturnValue({
      data: {
        credential_kem: MOCK_KEM_KEY,
      },
      isError: false,
      error: null,
      isFetching: false,
      refetch: mockRefetchPqcKeys,
    });
    mockSealChallengedPassword.mockResolvedValue(MOCK_ENVELOPE);
  });

  it('calls usePqcKeys with refetchOnWindowFocus: true and retry: false and derives readiness flags', () => {
    const { result } = renderHook(() => useTokenPasswordSetup(defaultOptions()));

    expect(mockUsePqcKeys).toHaveBeenCalledWith({ refetchOnWindowFocus: true, retry: false });
    expect(result.current.webCryptoAvailable).toBe(true);
    expect(result.current.kemKey).toEqual(MOCK_KEM_KEY);
    expect(result.current.pqcKeysIsError).toBe(false);
    expect(result.current.pqcKeysError).toBeNull();
    expect(result.current.pqcKeysIsRetrying).toBe(false);
    expect(result.current.canSubmit).toBe(true);

    act(() => {
      result.current.retryPqcKeys();
    });
    expect(mockRefetchPqcKeys).toHaveBeenCalledTimes(1);
  });

  it('rejects passwords shorter than 8 characters and focuses the password field', async () => {
    const opts = defaultOptions();
    const { result } = renderHook(() => useTokenPasswordSetup(opts));

    act(() => {
      result.current.handlePasswordChange('short7!');
      result.current.handleConfirmPasswordChange('short7!');
    });

    await act(async () => {
      await result.current.handleSubmit(fakeSubmitEvent());
    });

    expect(result.current.fieldErrors).toEqual({
      password: 'Password must be at least 8 characters.',
    });
    expect(result.current.submitError).toBeNull();
    expect(mockFocusFieldById).toHaveBeenCalledWith('test-password');
    expect(mockSealChallengedPassword).not.toHaveBeenCalled();
    expect(opts.onSubmitSealedPassword).not.toHaveBeenCalled();
  });

  it('rejects passwords longer than 256 characters and focuses the password field', async () => {
    const opts = defaultOptions();
    const { result } = renderHook(() => useTokenPasswordSetup(opts));
    const tooLong = 'a'.repeat(257);

    act(() => {
      result.current.handlePasswordChange(tooLong);
      result.current.handleConfirmPasswordChange(tooLong);
    });

    await act(async () => {
      await result.current.handleSubmit(fakeSubmitEvent());
    });

    expect(result.current.fieldErrors).toEqual({
      password: 'Password must be 256 characters or fewer.',
    });
    expect(mockFocusFieldById).toHaveBeenCalledWith('test-password');
    expect(mockSealChallengedPassword).not.toHaveBeenCalled();
  });

  it('rejects mismatched confirmation and focuses the confirm password field', async () => {
    const opts = defaultOptions();
    const { result } = renderHook(() => useTokenPasswordSetup(opts));

    act(() => {
      result.current.handlePasswordChange('ValidPass!2026');
      result.current.handleConfirmPasswordChange('DifferentPass!2026');
    });

    await act(async () => {
      await result.current.handleSubmit(fakeSubmitEvent());
    });

    expect(result.current.fieldErrors).toEqual({
      confirmPassword: 'Passwords do not match.',
    });
    expect(mockFocusFieldById).toHaveBeenCalledWith('test-confirm-password');
    expect(mockSealChallengedPassword).not.toHaveBeenCalled();
  });

  it('clears field errors individually as the user edits each input', async () => {
    const { result } = renderHook(() => useTokenPasswordSetup(defaultOptions()));

    act(() => {
      result.current.handlePasswordChange('short');
      result.current.handleConfirmPasswordChange('mismatch');
    });

    await act(async () => {
      await result.current.handleSubmit(fakeSubmitEvent());
    });

    expect(result.current.fieldErrors).toEqual({
      password: 'Password must be at least 8 characters.',
      confirmPassword: 'Passwords do not match.',
    });

    act(() => {
      result.current.handlePasswordChange('ValidPass!2026');
    });
    expect(result.current.fieldErrors.password).toBeUndefined();
    expect(result.current.fieldErrors.confirmPassword).toBe('Passwords do not match.');

    act(() => {
      result.current.handleConfirmPasswordChange('ValidPass!2026');
    });
    expect(result.current.fieldErrors.confirmPassword).toBeUndefined();
  });

  it('gates submission when WebCrypto is unavailable', async () => {
    mockIsWebCryptoAvailable.mockReturnValue(false);
    const opts = defaultOptions();
    const { result } = renderHook(() => useTokenPasswordSetup(opts));

    expect(result.current.webCryptoAvailable).toBe(false);
    expect(result.current.canSubmit).toBe(false);

    act(() => {
      result.current.handlePasswordChange('ValidPass!2026');
      result.current.handleConfirmPasswordChange('ValidPass!2026');
    });

    await act(async () => {
      await result.current.handleSubmit(fakeSubmitEvent());
    });

    expect(mockSealChallengedPassword).not.toHaveBeenCalled();
    expect(opts.onSubmitSealedPassword).not.toHaveBeenCalled();
  });

  it('gates submission when ML-KEM-768 key is unavailable', async () => {
    mockUsePqcKeys.mockReturnValue({
      data: undefined,
      isError: false,
      error: null,
      isFetching: false,
      refetch: mockRefetchPqcKeys,
    });
    const opts = defaultOptions();
    const { result } = renderHook(() => useTokenPasswordSetup(opts));

    expect(result.current.kemKey).toBeUndefined();
    expect(result.current.canSubmit).toBe(false);

    act(() => {
      result.current.handlePasswordChange('ValidPass!2026');
      result.current.handleConfirmPasswordChange('ValidPass!2026');
    });

    await act(async () => {
      await result.current.handleSubmit(fakeSubmitEvent());
    });

    expect(mockSealChallengedPassword).not.toHaveBeenCalled();
    expect(opts.onSubmitSealedPassword).not.toHaveBeenCalled();
  });

  it('gates submission when pqcKeysQuery is in an error state even if stale key data exists', async () => {
    const fetchErr = new Error('network down');
    mockUsePqcKeys.mockReturnValue({
      data: {
        credential_kem: MOCK_KEM_KEY,
      },
      isError: true,
      error: fetchErr,
      isFetching: true,
      refetch: mockRefetchPqcKeys,
    });
    const opts = defaultOptions();
    const { result } = renderHook(() => useTokenPasswordSetup(opts));

    expect(result.current.kemKey).toEqual(MOCK_KEM_KEY);
    expect(result.current.pqcKeysIsError).toBe(true);
    expect(result.current.pqcKeysError).toBe(fetchErr);
    expect(result.current.pqcKeysIsRetrying).toBe(true);
    expect(result.current.canSubmit).toBe(false);

    act(() => {
      result.current.handlePasswordChange('ValidPass!2026');
      result.current.handleConfirmPasswordChange('ValidPass!2026');
    });

    await act(async () => {
      await result.current.handleSubmit(fakeSubmitEvent());
    });

    expect(mockSealChallengedPassword).not.toHaveBeenCalled();
    expect(opts.onSubmitSealedPassword).not.toHaveBeenCalled();
  });

  it('returns early without validating when token is not ready', async () => {
    const opts = defaultOptions({ isTokenReady: false });
    const { result } = renderHook(() => useTokenPasswordSetup(opts));

    expect(result.current.canSubmit).toBe(false);

    await act(async () => {
      await result.current.handleSubmit(fakeSubmitEvent());
    });

    expect(result.current.fieldErrors).toEqual({});
    expect(mockFocusFieldById).not.toHaveBeenCalled();
    expect(mockSealChallengedPassword).not.toHaveBeenCalled();
  });

  it('seals boundary 8-char and 256-char passwords with AAD prefix and respects resetPendingOnSuccess', async () => {
    const onSubmitReset = vi.fn().mockResolvedValue(undefined);
    const { result: resetResult } = renderHook(() =>
      useTokenPasswordSetup(
        defaultOptions({
          getAadPrefix: () => 'auth.password-reset.confirm:rst-42',
          onSubmitSealedPassword: onSubmitReset,
          resetPendingOnSuccess: true,
        }),
      ),
    );

    const minValid = '12345678';
    act(() => {
      resetResult.current.handlePasswordChange(minValid);
      resetResult.current.handleConfirmPasswordChange(minValid);
    });

    await act(async () => {
      await resetResult.current.handleSubmit(fakeSubmitEvent());
    });

    expect(mockSealChallengedPassword).toHaveBeenCalledWith({
      aadPrefix: 'auth.password-reset.confirm:rst-42',
      plaintext: minValid,
    });
    expect(onSubmitReset).toHaveBeenCalledWith(MOCK_ENVELOPE);
    expect(resetResult.current.pending).toBe(false);

    const onSubmitInvite = vi.fn().mockResolvedValue(undefined);
    const { result: inviteResult } = renderHook(() =>
      useTokenPasswordSetup(
        defaultOptions({
          getAadPrefix: () => 'auth.invite.accept:inv-99',
          onSubmitSealedPassword: onSubmitInvite,
          resetPendingOnSuccess: false,
        }),
      ),
    );

    const maxValid = 'b'.repeat(256);
    act(() => {
      inviteResult.current.handlePasswordChange(maxValid);
      inviteResult.current.handleConfirmPasswordChange(maxValid);
    });

    await act(async () => {
      await inviteResult.current.handleSubmit(fakeSubmitEvent());
    });

    expect(mockSealChallengedPassword).toHaveBeenCalledWith({
      aadPrefix: 'auth.invite.accept:inv-99',
      plaintext: maxValid,
    });
    expect(onSubmitInvite).toHaveBeenCalledWith(MOCK_ENVELOPE);
    expect(inviteResult.current.pending).toBe(true);
  });

  it('surfaces fallback error message and resets pending when submission fails', async () => {
    const onSubmit = vi.fn().mockRejectedValue('unexpected failure');
    const { result } = renderHook(() =>
      useTokenPasswordSetup(
        defaultOptions({
          onSubmitSealedPassword: onSubmit,
          fallbackErrorMessage: 'Unable to activate account.',
          resetPendingOnSuccess: false,
        }),
      ),
    );

    act(() => {
      result.current.handlePasswordChange('ValidPass!2026');
      result.current.handleConfirmPasswordChange('ValidPass!2026');
    });

    await act(async () => {
      await result.current.handleSubmit(fakeSubmitEvent());
    });

    expect(result.current.submitError).toBe('Unable to activate account.');
    expect(result.current.pending).toBe(false);
  });
});
