import { act, renderHook } from '@testing-library/react';
import type { SubmitEvent } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PqcChallengedEnvelope } from '../lib/pqcCommon';

const mockUsePqcKeys = vi.fn<
  (options?: { retry?: boolean | number; refetchOnWindowFocus?: boolean }) => {
    data?: {
      credential_kem?: {
        key_id: string;
        algorithm: string;
        public_key_b64: string;
      };
    };
    isError?: boolean;
    error?: unknown;
    isFetching?: boolean;
    dataUpdatedAt?: number;
    refetch?: () => Promise<{
      isError?: boolean;
      data?: {
        credential_kem?: {
          key_id: string;
          algorithm: string;
          public_key_b64: string;
        };
      };
    }>;
  }
>();
const mockIsWebCryptoAvailable = vi.fn<() => boolean>();
const mockSealChallengedPassword =
  vi.fn<(entry: { aadPrefix: string; plaintext: string }) => Promise<PqcChallengedEnvelope>>();
const mockFocusFieldById = vi.fn<(id: string) => void>();

vi.mock('../api/pqcKeys', () => ({
  usePqcKeys: (options?: { retry?: boolean | number }) => mockUsePqcKeys(options),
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
    mockUsePqcKeys.mockReturnValue({
      data: {
        credential_kem: {
          key_id: 'kem-key-1',
          algorithm: 'ML-KEM-768',
          public_key_b64: 'cHVi',
        },
      },
    });
    mockSealChallengedPassword.mockResolvedValue(MOCK_ENVELOPE);
  });

  it('calls usePqcKeys with retry: false and derives readiness flags', () => {
    const { result } = renderHook(() => useTokenPasswordSetup(defaultOptions()));

    expect(mockUsePqcKeys).toHaveBeenCalledWith({ retry: false, refetchOnWindowFocus: true });
    expect(result.current.webCryptoAvailable).toBe(true);
    expect(result.current.hasKemKey).toBe(true);
    expect(result.current.canSubmit).toBe(true);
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
    mockUsePqcKeys.mockReturnValue({ data: undefined });
    const opts = defaultOptions();
    const { result } = renderHook(() => useTokenPasswordSetup(opts));

    expect(result.current.hasKemKey).toBe(false);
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

  it('refetches both PQC keys and failed token validation from onRetryValidation and onRetryPqcKeys', async () => {
    const pqcRefetch = vi.fn().mockResolvedValue({
      isError: false,
      data: {
        credential_kem: {
          key_id: 'kem-key-1',
          algorithm: 'ML-KEM-768',
          public_key_b64: 'cHVi',
        },
      },
    });
    const onRefetchToken = vi.fn().mockResolvedValue(undefined);
    mockUsePqcKeys.mockReturnValue({
      data: undefined,
      isError: true,
      error: new Error('offline'),
      isFetching: false,
      dataUpdatedAt: 0,
      refetch: pqcRefetch,
    });

    const { result } = renderHook(() =>
      useTokenPasswordSetup(
        defaultOptions({
          isTokenReady: false,
          hasTransientTokenError: true,
          onRefetchToken,
        }),
      ),
    );

    await act(async () => {
      await result.current.onRetryValidation();
    });
    expect(pqcRefetch).toHaveBeenCalledTimes(1);
    expect(onRefetchToken).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.onRetryPqcKeys();
    });
    expect(pqcRefetch).toHaveBeenCalledTimes(2);
    expect(onRefetchToken).toHaveBeenCalledTimes(2);
  });

  it('re-validates a transiently failed token query when PQC keys recover on window focus', () => {
    const onRefetchToken = vi.fn().mockResolvedValue(undefined);
    mockUsePqcKeys.mockReturnValue({
      data: undefined,
      isError: true,
      error: new Error('offline'),
      isFetching: false,
      dataUpdatedAt: 0,
      refetch: vi.fn(),
    });

    const { rerender } = renderHook(
      (props: UseTokenPasswordSetupOptions) => useTokenPasswordSetup(props),
      {
        initialProps: defaultOptions({
          isTokenReady: false,
          hasTransientTokenError: true,
          onRefetchToken,
        }),
      },
    );

    expect(onRefetchToken).not.toHaveBeenCalled();

    mockUsePqcKeys.mockReturnValue({
      data: {
        credential_kem: {
          key_id: 'kem-key-1',
          algorithm: 'ML-KEM-768',
          public_key_b64: 'cHVi',
        },
      },
      isError: false,
      error: null,
      isFetching: false,
      dataUpdatedAt: 1000,
      refetch: vi.fn(),
    });

    rerender(
      defaultOptions({
        isTokenReady: false,
        hasTransientTokenError: true,
        onRefetchToken,
      }),
    );

    expect(onRefetchToken).toHaveBeenCalledTimes(1);
  });

  it('keeps canSubmit true while pending and ignores duplicate handleSubmit calls during an in-flight submission', async () => {
    let resolveSubmit!: () => void;
    const onSubmit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const { result } = renderHook(() =>
      useTokenPasswordSetup(
        defaultOptions({
          onSubmitSealedPassword: onSubmit,
          resetPendingOnSuccess: true,
        }),
      ),
    );

    act(() => {
      result.current.handlePasswordChange('ValidPass!2026');
      result.current.handleConfirmPasswordChange('ValidPass!2026');
    });

    let firstSubmit!: Promise<void>;
    act(() => {
      firstSubmit = result.current.handleSubmit(fakeSubmitEvent());
    });

    expect(result.current.pending).toBe(true);
    expect(result.current.canSubmit).toBe(true);

    // Duplicate submission while pending is ignored.
    await act(async () => {
      await result.current.handleSubmit(fakeSubmitEvent());
    });

    expect(mockSealChallengedPassword).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSubmit();
      await firstSubmit;
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(result.current.pending).toBe(false);
  });
});
