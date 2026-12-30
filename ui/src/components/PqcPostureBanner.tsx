import { ShieldCheck } from 'lucide-react';
import type { PqcPublicKeysResponse } from '../api/types';
import { LoadingStatus } from './LiveStatusRegion';
import { QueryErrorBanner } from './QueryErrorBanner';

const DEFAULT_ERROR_FALLBACK =
  'The server did not respond. Active post-quantum key details are unavailable.';

export interface PqcPostureBannerProps {
  keys: PqcPublicKeysResponse | undefined;
  isLoading: boolean;
  error: unknown;
  isFetching: boolean;
  onRetry: () => void;
  errorFallback?: string;
  enabled?: boolean;
}

/**
 * Presentational post-quantum security posture strip with loading and retryable error states.
 */
export function PqcPostureBanner({
  keys,
  isLoading,
  error,
  isFetching,
  onRetry,
  errorFallback = DEFAULT_ERROR_FALLBACK,
  enabled = true,
}: PqcPostureBannerProps) {
  if (!enabled) {
    return null;
  }

  return (
    <>
      <LoadingStatus active={isLoading} as="p" className="text-sm text-slate-600">
        Loading post-quantum keys…
      </LoadingStatus>
      {isLoading ? null : error ? (
        <QueryErrorBanner
          error={error}
          title="Unable to load post-quantum keys."
          fallback={errorFallback}
          onRetry={onRetry}
          isRetrying={isFetching}
          testId="pqc-keys-error-banner"
        />
      ) : !keys ? null : (
        <section
          aria-label="Post-quantum security posture"
          className="rounded-xl border border-emerald-200 bg-emerald-50/70 px-4 py-2.5 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-emerald-100 border border-emerald-200 text-emerald-800">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
            </div>
            <span className="text-xs font-semibold text-emerald-900">
              End-to-End NIST Post-Quantum Cryptography Active
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-emerald-900">
            <span className="rounded-full bg-white border border-emerald-200 px-2.5 py-0.5 font-medium">
              KEM: {keys.credential_kem.key_id}
            </span>
            <span className="rounded-full bg-white border border-emerald-200 px-2.5 py-0.5 font-medium">
              DSA: {keys.audit_signing.key_id}
            </span>
          </div>
        </section>
      )}
    </>
  );
}
