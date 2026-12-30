import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import {
  ChevronRight,
  KeyRound,
  LoaderCircle,
  RefreshCw,
  TriangleExclamationPoint,
} from 'lucide-react';
import { ApiClientError, errorMessage } from '../api/client';
import { usePqcKeys } from '../api/pqcKeys';
import type { PqcKeySummary } from '../api/types';
import { isWebCryptoAvailable, shortFingerprint } from '../lib/pqcCommon';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { OutlinedButton } from './FormControls';
import { SecureContextBanner } from './SecureContextBanner';

const OFFLINE_KEY_FETCH_MESSAGE = 'Cannot reach unbak-server to fetch the encryption key.';

function offlineKeyErrorDetail(error: unknown): string {
  if (
    error instanceof ApiClientError &&
    (error.code === 'SERVER_UNREACHABLE' || error.code === 'NETWORK_ERROR')
  ) {
    return OFFLINE_KEY_FETCH_MESSAGE;
  }
  return errorMessage(error, OFFLINE_KEY_FETCH_MESSAGE);
}

export function isServerDisconnectError(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    (error.code === 'SERVER_UNREACHABLE' || error.code === 'NETWORK_ERROR')
  );
}

export interface UsePqcKeyStatusOptions {
  /** Called when a PQC key fetch completes and recovers a valid KEM key. */
  onRecovered?: () => void;
}

/**
 * Shared PQC public-key lifecycle hook for authentication and password screens (`LoginScreen`,
 * `InviteActivationScreen`, `PasswordResetScreen`, `ChangePasswordDialog`). Enables window-focus
 * recovery, disables automatic retry backoff, and tracks manual Retry / mid-submit disconnect
 * refetches.
 */
export function usePqcKeyStatus(options?: UsePqcKeyStatusOptions) {
  const pqcKeysQuery = usePqcKeys({ refetchOnWindowFocus: true, retry: false });
  const [retryingError, setRetryingError] = useState<unknown>(null);

  const webCryptoAvailable = isWebCryptoAvailable();
  const kemKey = pqcKeysQuery.data?.credential_kem;
  const isOffline = pqcKeysQuery.isError || retryingError !== null;
  const isRetrying = pqcKeysQuery.isFetching || retryingError !== null;
  const offlineError = pqcKeysQuery.isError ? pqcKeysQuery.error : retryingError;

  const onRecoveredRef = useRef(options?.onRecovered);
  useEffect(() => {
    onRecoveredRef.current = options?.onRecovered;
  });

  const prevDataUpdatedAt = useRef(pqcKeysQuery.dataUpdatedAt);
  useEffect(() => {
    if (pqcKeysQuery.dataUpdatedAt > prevDataUpdatedAt.current && !pqcKeysQuery.isError && kemKey) {
      onRecoveredRef.current?.();
    }
    prevDataUpdatedAt.current = pqcKeysQuery.dataUpdatedAt;
  }, [pqcKeysQuery.dataUpdatedAt, pqcKeysQuery.isError, kemKey]);

  const handleRetry = async () => {
    setRetryingError(pqcKeysQuery.error ?? new Error(OFFLINE_KEY_FETCH_MESSAGE));
    try {
      const result = await pqcKeysQuery.refetch();
      if (!result.isError && result.data?.credential_kem) {
        onRecoveredRef.current?.();
      }
    } finally {
      setRetryingError(null);
    }
  };

  const refetchAfterDisconnect = async (err: unknown) => {
    setRetryingError(err);
    try {
      await pqcKeysQuery.refetch();
    } finally {
      setRetryingError(null);
    }
  };

  const refetchKeys = async () => {
    const result = await pqcKeysQuery.refetch();
    if (!result.isError && result.data?.credential_kem) {
      onRecoveredRef.current?.();
    }
  };

  return {
    webCryptoAvailable,
    kemKey,
    isOffline,
    isRetrying,
    offlineError,
    handleRetry,
    refetchKeys,
    refetchAfterDisconnect,
  };
}

export interface PqcKeyStatusBannerProps {
  /** Accessible label for the wrapping status region. */
  ariaLabel: string;
  /** Whether browser Web Crypto (`crypto.subtle`) is available in this context. */
  webCryptoAvailable: boolean;
  /** True when fetching the PQC key failed or the server is known to be unreachable. */
  isError: boolean;
  /** Error object from the PQC key query or disconnect handler. */
  error: unknown;
  /** True while a manual or automatic retry request is in flight. */
  isRetrying: boolean;
  /** Callback invoked when the user clicks the Retry button. */
  onRetry: () => void;
  /** Loaded ML-KEM-768 credential key, when available. */
  kemKey?: PqcKeySummary;
  /** Heading/message displayed when encryption is ready. */
  readyLabel: string;
  /** Secondary message displayed while connecting to unbak-server. */
  loadingLabel: string;
  /** Enables the expandable Security details disclosure in the ready state. */
  showSecurityDetails?: boolean;
  /** Optional DOM id for the expandable Security details panel. */
  detailsId?: string;
  /** Optional element to focus after an offline Retry recovers and clears the error banner. */
  retryReturnFocusRef?: RefObject<HTMLElement | null>;
  /** Optional secondary element to focus when `retryReturnFocusRef` is unavailable or disabled. */
  retryFallbackRef?: RefObject<HTMLElement | null>;
  /**
   * Whether retry focus restoration may fall back to `#main-content`.
   * Defaults to `true`. Set to `false` inside modal dialogs so focus never escapes the dialog.
   */
  fallbackToMainContent?: boolean;
  /** When `true`, hides the banner once encryption is ready (e.g. SSO-only login). */
  hideWhenReady?: boolean;
}

/**
 * Shared post-quantum key status banner for authentication and password screens.
 * Renders four states in priority order:
 * 1. Missing Web Crypto (`SecureContextBanner`)
 * 2. Server unreachable (`role="alert"` + `Retry` button with post-recovery focus restore)
 * 3. Encrypted ready (announced via persistent `role="status"` + optional `Security details`)
 * 4. Connecting spinner (announced via persistent `role="status"`)
 */
export function PqcKeyStatusBanner({
  ariaLabel,
  webCryptoAvailable,
  isError,
  error,
  isRetrying,
  onRetry,
  kemKey,
  readyLabel,
  loadingLabel,
  showSecurityDetails = false,
  detailsId,
  retryReturnFocusRef,
  retryFallbackRef,
  fallbackToMainContent = true,
  hideWhenReady = false,
}: PqcKeyStatusBannerProps) {
  const [securityDetailsOpen, setSecurityDetailsOpen] = useState(false);
  const generatedDetailsId = useId();
  const resolvedDetailsId = detailsId ?? generatedDetailsId;

  const armRetryFocusRestore = useDismissFocusRestore({
    isVisible: isError,
    returnFocusRef: retryReturnFocusRef,
    fallbackRef: retryFallbackRef,
    fallbackToMainContent,
  });

  const handleRetryClick = () => {
    armRetryFocusRestore();
    onRetry();
  };

  if (!webCryptoAvailable) {
    return <SecureContextBanner ariaLabel={ariaLabel} />;
  }

  const isReady = !isError && Boolean(kemKey);
  const isConnecting = !isError && !kemKey;

  if (hideWhenReady && isReady) {
    return null;
  }

  return (
    <section
      aria-label={ariaLabel}
      className={
        isError
          ? 'rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-900'
          : isReady
            ? 'rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900 space-y-2'
            : 'rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700'
      }
    >
      <div
        className={
          isError
            ? 'sr-only'
            : isReady
              ? 'flex items-center justify-between gap-2'
              : 'flex items-center gap-2.5'
        }
      >
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className={
            isError
              ? undefined
              : isReady
                ? 'flex items-center gap-2 min-w-0'
                : 'flex items-center gap-2.5 min-w-0'
          }
        >
          {isReady && (
            <>
              <KeyRound className="h-4 w-4 shrink-0" aria-hidden="true" />
              <div className="font-semibold">{readyLabel}</div>
            </>
          )}
          {isConnecting && (
            <>
              <LoaderCircle
                className="h-4 w-4 shrink-0 animate-spin text-slate-600"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <div className="font-semibold text-slate-800">Connecting to unbak-server…</div>
                <div className="truncate text-[11px] text-slate-600">{loadingLabel}</div>
              </div>
            </>
          )}
        </div>
        {isReady && showSecurityDetails && (
          <button
            type="button"
            aria-expanded={securityDetailsOpen}
            aria-controls={securityDetailsOpen ? resolvedDetailsId : undefined}
            onClick={() => setSecurityDetailsOpen((prev) => !prev)}
            className="focus-ring-visible inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-emerald-900 hover:bg-emerald-100"
          >
            <ChevronRight
              className={`h-3 w-3 transition-transform ${securityDetailsOpen ? 'rotate-90' : ''}`}
              aria-hidden="true"
            />
            Security details
          </button>
        )}
      </div>

      {isReady && showSecurityDetails && securityDetailsOpen && kemKey && (
        <div
          id={resolvedDetailsId}
          className="rounded-lg border border-emerald-200/80 bg-white/75 px-2.5 py-1.5 text-[11px] text-emerald-950 space-y-0.5"
        >
          <div className="font-medium">Post-quantum key encapsulation (ML-KEM-768 + ML-DSA-65)</div>
          <div className="truncate font-mono opacity-85">
            {`${kemKey.key_id} · ${shortFingerprint(kemKey.fingerprint_sha256)}`}
          </div>
        </div>
      )}

      {isError && (
        <div className="flex items-center justify-between gap-3">
          <div role="alert" className="flex items-start gap-2.5 min-w-0">
            <TriangleExclamationPoint
              className="mt-0.5 h-4 w-4 shrink-0 text-rose-700"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <div className="font-semibold leading-snug text-rose-900">Server unreachable</div>
              <div className="mt-0.5 text-[11px] leading-tight text-rose-700 wrap-break-word">
                {offlineKeyErrorDetail(error)}
              </div>
            </div>
          </div>
          <OutlinedButton
            tone="danger"
            disabled={isRetrying}
            onClick={handleRetryClick}
            size="sm"
            className="shrink-0"
          >
            <RefreshCw
              className={`h-3 w-3 ${isRetrying ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>{isRetrying ? 'Retrying…' : 'Retry'}</span>
          </OutlinedButton>
        </div>
      )}
    </section>
  );
}
