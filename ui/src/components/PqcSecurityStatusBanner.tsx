import { useId, useState } from 'react';
import { AlertTriangle, ChevronRight, KeyRound, Loader2, RefreshCw } from 'lucide-react';
import { ApiClientError, errorMessage } from '../api/client';
import { usePqcKeys, type UsePqcKeysOptions } from '../api/pqcKeys';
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

export interface PqcSecurityStatusBannerProps {
  /** Accessible label for the status region. */
  ariaLabel: string;
  /** Heading shown when the PQC KEM key is loaded and ready. */
  activeLabel?: string;
  /** Secondary message shown while connecting to fetch the PQC key. */
  connectingDetail?: string;
  /** Whether browser WebCrypto (`crypto.subtle`) is available. */
  webCryptoAvailable: boolean;
  /** Loaded PQC credential KEM key, if available. */
  kemKey?: PqcKeySummary | null;
  /** Whether the PQC key query is currently in an offline/error state. */
  isOffline: boolean;
  /** Whether a manual or disconnect-triggered retry is in progress. */
  isRetrying: boolean;
  /** Error object describing why the PQC key fetch failed. */
  offlineError?: unknown;
  /** Callback invoked when the user clicks the Retry button. */
  onRetry: () => void | Promise<unknown>;
  /** Optional stable ID for the expandable security details panel. */
  detailsId?: string;
}

/**
 * Shared PQC transport security status banner for unauthenticated auth screens.
 *
 * Handles:
 * - Insecure context (`SecureContextBanner`) when `crypto.subtle` is unavailable
 * - Offline / key-fetch error (`role="alert"`) with a `Retry` button (WCAG 4.1.3 / ARIA19)
 * - Active post-quantum encryption banner with expandable key details
 * - Connecting / loading state (`role="status"`) while fetching keys (WCAG 4.1.3 / ARIA22)
 */
export function PqcSecurityStatusBanner({
  ariaLabel,
  activeLabel = 'Encrypted sign-in active',
  connectingDetail = 'Preparing encrypted sign-in…',
  webCryptoAvailable,
  kemKey,
  isOffline,
  isRetrying,
  offlineError,
  onRetry,
  detailsId,
}: PqcSecurityStatusBannerProps) {
  const generatedDetailsId = useId();
  const resolvedDetailsId = detailsId ?? generatedDetailsId;
  const [securityDetailsOpen, setSecurityDetailsOpen] = useState(false);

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
          onClick={() => void onRetry()}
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
        </div>
        {securityDetailsOpen && (
          <div
            id={resolvedDetailsId}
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

/**
 * Coordinates `usePqcKeys` with WebCrypto availability, offline error state, and
 * manual or disconnect-triggered retries for public auth screens.
 */
export function usePqcSecurityStatus(options?: UsePqcKeysOptions) {
  const pqcKeysQuery = usePqcKeys({ retry: false, ...options });
  const [retryingError, setRetryingError] = useState<unknown>(null);

  const webCryptoAvailable = isWebCryptoAvailable();
  const kemKey = pqcKeysQuery.data?.credential_kem;
  const isOffline = pqcKeysQuery.isError || retryingError !== null;
  const isRetrying = pqcKeysQuery.isFetching || retryingError !== null;
  const offlineError = pqcKeysQuery.isError ? pqcKeysQuery.error : retryingError;
  const canEncrypt = webCryptoAvailable && Boolean(kemKey) && !isOffline;

  const retry = async (overrideError?: unknown): Promise<boolean> => {
    setRetryingError(overrideError ?? pqcKeysQuery.error ?? new Error(OFFLINE_KEY_FETCH_MESSAGE));
    try {
      const result = await pqcKeysQuery.refetch();
      return !result.isError && Boolean(result.data?.credential_kem);
    } finally {
      setRetryingError(null);
    }
  };

  return {
    pqcKeysQuery,
    webCryptoAvailable,
    kemKey,
    isOffline,
    isRetrying,
    offlineError,
    canEncrypt,
    retry,
  };
}
