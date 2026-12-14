import type { ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { LoadingStatus } from './LiveStatusRegion';
import { QueryErrorBanner } from './QueryErrorBanner';

export interface AsyncSectionProps {
  /** True while the backing query is performing its initial load. */
  isLoading: boolean;
  /** Query error object, if the request failed. */
  error?: unknown;
  /** True when loaded data is empty and `empty` should render instead of `children`. */
  isEmpty?: boolean;
  /** Retry handler passed to `QueryErrorBanner` (typically `() => void query.refetch()`). */
  onRetry?: () => void;
  /** True while a failed query is actively refetching. */
  isRetrying?: boolean;
  /** Accessible loading status text when `loadingContent` is omitted. Defaults to `"Loading…"`. */
  loadingLabel?: string;
  /** Optional custom loading view (must preserve `role="status"` when replacing default). */
  loadingContent?: ReactNode;
  /** Optional extra class names for the default `LoadingStatus` container. */
  loadingClassName?: string;
  /** Plain-language heading for `QueryErrorBanner`. */
  errorTitle?: string;
  /** Fallback detail message when `error` has no readable message. */
  errorFallback?: string;
  /** Optional custom error view (e.g. secondary panel sharing an already-alerted query). */
  errorContent?: ReactNode;
  /** Optional extra class names for the `QueryErrorBanner` wrapper. */
  errorClassName?: string;
  /** Empty-state view rendered when `!isLoading && !error && isEmpty`. */
  empty?: ReactNode;
  /** Loaded content rendered only when `!isLoading && !error && !isEmpty`. */
  children: ReactNode;
}

/**
 * Shared async state boundary enforcing a strict, mutually exclusive state order:
 * 1. Loading (`role="status"` via `LoadingStatus`)
 * 2. Error with retry (`role="alert"` via `QueryErrorBanner`)
 * 3. Empty (`empty` slot, typically `EmptyState`)
 * 4. Loaded content (`children`)
 *
 * Prevents blank containers, false empty-state flashes during fetches, and overlapping
 * error + empty messages.
 */
export function AsyncSection({
  isLoading,
  error,
  isEmpty = false,
  onRetry,
  isRetrying = false,
  loadingLabel = 'Loading…',
  loadingContent,
  loadingClassName,
  errorTitle,
  errorFallback,
  errorContent,
  errorClassName,
  empty,
  children,
}: AsyncSectionProps) {
  if (isLoading) {
    if (loadingContent !== undefined) {
      return <>{loadingContent}</>;
    }
    return (
      <LoadingStatus
        className={`flex items-center gap-2 text-sm text-slate-500 ${loadingClassName ?? 'py-6'}`}
      >
        <Loader2 className="h-4 w-4 animate-spin text-indigo-600 shrink-0" aria-hidden="true" />
        {loadingLabel}
      </LoadingStatus>
    );
  }

  if (error) {
    if (errorContent !== undefined) {
      return <>{errorContent}</>;
    }
    return (
      <div className={errorClassName}>
        <QueryErrorBanner
          error={error}
          title={errorTitle}
          fallback={errorFallback}
          onRetry={onRetry ?? (() => {})}
          isRetrying={isRetrying}
        />
      </div>
    );
  }

  if (isEmpty && empty !== undefined) {
    return <>{empty}</>;
  }

  return <>{children}</>;
}
