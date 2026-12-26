import { useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, ChevronRight, KeyRound, Loader2, RefreshCw } from 'lucide-react';
import { ApiClientError, errorMessage } from '../api/client';
import { usePqcKeys } from '../api/pqcKeys';
import type { PqcKeySummary } from '../api/types';
import { isWebCryptoAvailable, shortFingerprint } from '../lib/pqcCommon';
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
 * Shared PQC public-key lifecycle hook for public authentication screens (`LoginScreen`,
 * `InviteActivationScreen`, `PasswordResetScreen`). Enables window-focus recovery, disables
 * automatic retry backoff, and tracks manual Retry / mid-submit disconnect refetches.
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

  return {
    webCryptoAvailable,
    kemKey,
    isOffline,
    isRetrying,
    offlineError,
    handleRetry,
    refetchAfterDisconnect,
  };
}

export interface PqcKeyStatusBannerProps {
  /** Accessible label for the wrapping `<section>` status landmark. */
  ariaLabel?: string;
  /** Whether browser Web Crypto (`crypto.subtle`) is available. */
  webCryptoAvailable: boolean;
  /** True when fetching `/crypto/pqc-keys` failed or a disconnect refetch is in flight. */
  isOffline: boolean;
  /** True while a manual Retry or disconnect refetch is actively in flight. */
  isRetrying: boolean;
  /** Error object rendered in the offline alert banner. */
  offlineError: unknown;
  /** Active ML-KEM-768 key summary when loaded. */
  kemKey?: PqcKeySummary;
  /** Retry callback invoked when the user clicks the inline Retry button. */
  onRetry: () => void;
  /** Heading for the active encrypted state. */
  activeLabel?: string;
  /** Subtext shown while connecting to `unbak-server`. */
  connectingDetail?: string;
  /** Optional explicit element id for the collapsible security details panel. */
  detailsId?: string;
}

/**
 * Shared security status banner across public authentication flows (`LoginScreen`,
 * `InviteActivationScreen`, `PasswordResetScreen`). Renders all four states:
 * 1. Insecure context (`SecureContextBanner`)
 * 2. Server unreachable with inline Retry button
 * 3. Encrypted submission active with expandable key fingerprint details
 * 4. Connecting to `unbak-server…`
 */
export function PqcKeyStatusBanner({
  ariaLabel = 'Security status',
  webCryptoAvailable,
  isOffline,
  isRetrying,
  offlineError,
  kemKey,
  onRetry,
  activeLabel = 'Encrypted submission active',
  connectingDetail = 'Preparing encrypted submission…',
  detailsId,
}: PqcKeyStatusBannerProps) {
  const [securityDetailsOpen, setSecurityDetailsOpen] = useState(false);
  const generatedDetailsId = useId();
  const detailsPanelId = detailsId ?? generatedDetailsId;

  if (!webCryptoAvailable) {
    return <SecureContextBanner ariaLabel={ariaLabel} />;
  }

  if (isOffline) {
    return (
      <section
        aria-label={ariaLabel}
        className="flex items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-900"
      >
        <div role="alert" className="flex items-start gap-2.5 min-w-0">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-700" aria-hidden="true" />
          <div className="min-w-0">
            <div className="font-semibold leading-snug text-rose-900">Server unreachable</div>
            <div className="mt-0.5 text-[11px] leading-tight text-rose-700">
              {offlineKeyErrorDetail(offlineError)}
            </div>
          </div>
        </div>
        <OutlinedButton
          tone="danger"
          disabled={isRetrying}
          onClick={onRetry}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors"
        >
          <RefreshCw className={`h-3 w-3 ${isRetrying ? 'animate-spin' : ''}`} aria-hidden="true" />
          <span>{isRetrying ? 'Retrying…' : 'Retry'}</span>
        </OutlinedButton>
      </section>
    );
  }

  if (kemKey) {
    return (
      <section
        aria-label={ariaLabel}
        className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900 space-y-2"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <KeyRound className="h-4 w-4 shrink-0" aria-hidden="true" />
            <div className="font-semibold">{activeLabel}</div>
          </div>
          <button
            type="button"
            aria-expanded={securityDetailsOpen}
            aria-controls={securityDetailsOpen ? detailsPanelId : undefined}
            onClick={() => setSecurityDetailsOpen((prev) => !prev)}
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-emerald-900 hover:bg-emerald-100"
          >
            <ChevronRight
              className={`h-3 w-3 transition-transform ${securityDetailsOpen ? 'rotate-90' : ''}`}
              aria-hidden="true"
            />
            Security details
          </button>
        </div>
        {securityDetailsOpen && (
          <div
            id={detailsPanelId}
            className="rounded-lg border border-emerald-200/80 bg-white/75 px-2.5 py-1.5 text-[11px] text-emerald-950 space-y-0.5"
          >
            <div className="font-medium">
              Post-quantum key encapsulation (ML-KEM-768 + ML-DSA-65)
            </div>
            <div className="truncate font-mono opacity-85">
              {`${kemKey.key_id} · ${shortFingerprint(kemKey.fingerprint_sha256)}`}
            </div>
          </div>
        )}
      </section>
    );
  }

  return (
    <section
      aria-label={ariaLabel}
      className="flex items-center gap-2.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700"
    >
      <div role="status" className="flex items-center gap-2.5 min-w-0">
        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-slate-500" aria-hidden="true" />
        <div className="min-w-0">
          <div className="font-semibold text-slate-800">Connecting to unbak-server…</div>
          <div className="truncate text-[11px] text-slate-500">{connectingDetail}</div>
        </div>
      </div>
    </section>
  );
}
