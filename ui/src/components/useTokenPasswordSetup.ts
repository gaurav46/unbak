import { useState, type SubmitEvent } from 'react';
import { errorMessage } from '../api/client';
import { usePqcKeys } from '../api/pqcKeys';
import type { PqcKeySummary } from '../api/types';
import { focusFieldById } from './FormControls';
import { sealChallengedPassword } from '../lib/pqcChallenge';
import { isWebCryptoAvailable, type PqcChallengedEnvelope } from '../lib/pqcCommon';

export interface TokenPasswordFieldErrors {
  password?: string;
  confirmPassword?: string;
}

export interface UseTokenPasswordSetupOptions {
  passwordFieldId: string;
  confirmPasswordFieldId: string;
  isTokenReady: boolean;
  getAadPrefix: () => string | null;
  onSubmitSealedPassword: (pqcEncryptedPassword: PqcChallengedEnvelope) => Promise<void>;
  fallbackErrorMessage: string;
  resetPendingOnSuccess: boolean;
}

export interface UseTokenPasswordSetupResult {
  password: string;
  confirmPassword: string;
  fieldErrors: TokenPasswordFieldErrors;
  submitError: string | null;
  pending: boolean;
  webCryptoAvailable: boolean;
  kemKey?: PqcKeySummary;
  pqcKeysIsError: boolean;
  pqcKeysError: unknown;
  pqcKeysIsRetrying: boolean;
  retryPqcKeys: () => void;
  canSubmit: boolean;
  handlePasswordChange: (value: string) => void;
  handleConfirmPasswordChange: (value: string) => void;
  handleSubmit: (event: SubmitEvent<HTMLFormElement>) => Promise<void>;
}

export function useTokenPasswordSetup({
  passwordFieldId,
  confirmPasswordFieldId,
  isTokenReady,
  getAadPrefix,
  onSubmitSealedPassword,
  fallbackErrorMessage,
  resetPendingOnSuccess,
}: UseTokenPasswordSetupOptions): UseTokenPasswordSetupResult {
  const pqcKeysQuery = usePqcKeys({ refetchOnWindowFocus: true, retry: false });

  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<TokenPasswordFieldErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const webCryptoAvailable = isWebCryptoAvailable();
  const kemKey = pqcKeysQuery.data?.credential_kem;
  const canSubmit =
    webCryptoAvailable && Boolean(kemKey) && !pqcKeysQuery.isError && isTokenReady && !pending;

  const retryPqcKeys = () => {
    void pqcKeysQuery.refetch();
  };

  const handlePasswordChange = (value: string) => {
    setPassword(value);
    if (fieldErrors.password) {
      setFieldErrors((prev) => ({ ...prev, password: undefined }));
    }
  };

  const handleConfirmPasswordChange = (value: string) => {
    setConfirmPassword(value);
    if (fieldErrors.confirmPassword) {
      setFieldErrors((prev) => ({ ...prev, confirmPassword: undefined }));
    }
  };

  const handleSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isTokenReady) return;

    const nextErrors: TokenPasswordFieldErrors = {};
    if (password.length < 8) {
      nextErrors.password = 'Password must be at least 8 characters.';
    } else if (password.length > 256) {
      nextErrors.password = 'Password must be 256 characters or fewer.';
    }
    if (confirmPassword !== password) {
      nextErrors.confirmPassword = 'Passwords do not match.';
    }
    if (nextErrors.password || nextErrors.confirmPassword) {
      setFieldErrors(nextErrors);
      setSubmitError(null);
      focusFieldById(nextErrors.password ? passwordFieldId : confirmPasswordFieldId);
      return;
    }
    if (!canSubmit) return;

    const aadPrefix = getAadPrefix();
    if (!aadPrefix) return;

    setFieldErrors({});
    setSubmitError(null);
    setPending(true);
    try {
      const pqcEncryptedPassword = await sealChallengedPassword({
        aadPrefix,
        plaintext: password,
      });
      await onSubmitSealedPassword(pqcEncryptedPassword);
      if (resetPendingOnSuccess) {
        setPending(false);
      }
    } catch (err) {
      setSubmitError(errorMessage(err, fallbackErrorMessage));
      setPending(false);
    }
  };

  return {
    password,
    confirmPassword,
    fieldErrors,
    submitError,
    pending,
    webCryptoAvailable,
    kemKey,
    pqcKeysIsError: pqcKeysQuery.isError,
    pqcKeysError: pqcKeysQuery.error,
    pqcKeysIsRetrying: pqcKeysQuery.isFetching,
    retryPqcKeys,
    canSubmit,
    handlePasswordChange,
    handleConfirmPasswordChange,
    handleSubmit,
  };
}
