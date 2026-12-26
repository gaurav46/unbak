import { useRef, useState, type SubmitEvent } from 'react';
import { errorMessage } from '../api/client';
import type { PqcKeySummary } from '../api/types';
import { focusFieldById } from './FormControls';
import { isServerDisconnectError, usePqcKeyStatus } from './PqcKeyStatusBanner';
import { sealChallengedPassword } from '../lib/pqcChallenge';
import type { PqcChallengedEnvelope } from '../lib/pqcCommon';

export interface TokenPasswordFieldErrors {
  password?: string;
  confirmPassword?: string;
}

export interface UseTokenPasswordSetupOptions {
  passwordFieldId: string;
  confirmPasswordFieldId: string;
  isTokenReady: boolean;
  hasTransientTokenError?: boolean;
  onRefetchToken?: () => Promise<unknown>;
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
  hasKemKey: boolean;
  kemKey?: PqcKeySummary;
  isOffline: boolean;
  isRetrying: boolean;
  isRetryingToken: boolean;
  offlineError: unknown;
  onRetryPqcKeys: () => Promise<void>;
  onRetryValidation: () => Promise<void>;
  canSubmit: boolean;
  handlePasswordChange: (value: string) => void;
  handleConfirmPasswordChange: (value: string) => void;
  handleSubmit: (event: SubmitEvent<HTMLFormElement>) => Promise<void>;
}

export function useTokenPasswordSetup({
  passwordFieldId,
  confirmPasswordFieldId,
  isTokenReady,
  hasTransientTokenError = false,
  onRefetchToken,
  getAadPrefix,
  onSubmitSealedPassword,
  fallbackErrorMessage,
  resetPendingOnSuccess,
}: UseTokenPasswordSetupOptions): UseTokenPasswordSetupResult {
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<TokenPasswordFieldErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [isRetryingToken, setIsRetryingToken] = useState(false);
  const isCoordinatedRetryingRef = useRef(false);

  const pqcStatus = usePqcKeyStatus({
    onRecovered: () => {
      setSubmitError(null);
      if (hasTransientTokenError && onRefetchToken && !isCoordinatedRetryingRef.current) {
        void onRefetchToken();
      }
    },
  });
  const hasKemKey = Boolean(pqcStatus.kemKey);
  const canSubmit =
    pqcStatus.webCryptoAvailable && hasKemKey && !pqcStatus.isOffline && isTokenReady && !pending;

  const handleCoordinatedRetry = async () => {
    isCoordinatedRetryingRef.current = true;
    const shouldRefetchToken = Boolean(hasTransientTokenError && onRefetchToken);
    if (shouldRefetchToken) {
      setIsRetryingToken(true);
    }
    try {
      const tasks: Promise<unknown>[] = [
        pqcStatus.isOffline || !hasKemKey ? pqcStatus.handleRetry() : pqcStatus.refetchKeys(),
      ];
      if (shouldRefetchToken && onRefetchToken) {
        tasks.push(onRefetchToken());
      }
      await Promise.all(tasks);
    } finally {
      isCoordinatedRetryingRef.current = false;
      setIsRetryingToken(false);
    }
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
      if (isServerDisconnectError(err)) {
        await pqcStatus.refetchAfterDisconnect(err);
      }
    }
  };

  return {
    password,
    confirmPassword,
    fieldErrors,
    submitError,
    pending,
    webCryptoAvailable: pqcStatus.webCryptoAvailable,
    hasKemKey,
    kemKey: pqcStatus.kemKey,
    isOffline: pqcStatus.isOffline,
    isRetrying: pqcStatus.isRetrying,
    isRetryingToken,
    offlineError: pqcStatus.offlineError,
    onRetryPqcKeys: handleCoordinatedRetry,
    onRetryValidation: handleCoordinatedRetry,
    canSubmit,
    handlePasswordChange,
    handleConfirmPasswordChange,
    handleSubmit,
  };
}
