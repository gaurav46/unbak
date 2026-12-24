import { AlertCircle, RefreshCw } from 'lucide-react';
import { errorMessage } from '../api/client';
import { OutlinedButton } from './FormControls';

export interface QueryErrorBannerProps {
  /** Query error object from TanStack Query. */
  error: unknown;
  /** Plain-language heading describing what failed to load. */
  title?: string;
  /** Fallback detail message when `error` has no readable message. */
  fallback?: string;
  /** Callback invoked when the user clicks Retry (typically `() => void query.refetch()`). */
  onRetry: () => void;
  /** True while the failed query is actively refetching. */
  isRetrying?: boolean;
  /** Optional extra class names for the outer container. */
  className?: string;
  /** Optional `data-testid` for targeted testing. */
  testId?: string;
}

/**
 * Shared inline query error recovery banner styled with Material 3 semantic error tokens and
 * `OutlinedButton` (WCAG 2.2 SC 1.4.11 >= 3:1 border contrast in light and dark themes).
 */
export function QueryErrorBanner({
  error,
  title,
  fallback = 'The server did not respond. Your session is still active.',
  onRetry,
  isRetrying = false,
  className,
  testId,
}: QueryErrorBannerProps) {
  const detail = errorMessage(error, fallback);

  return (
    <div
      role="alert"
      data-testid={testId}
      className={`w-full rounded-lg border border-rose-200 bg-rose-50 px-4 py-3.5 flex flex-wrap items-center justify-between gap-3 ${className ?? ''}`}
    >
      <div className="flex items-start gap-3 min-w-0 flex-1">
        <AlertCircle className="h-4 w-4 text-rose-600 shrink-0 mt-0.5" aria-hidden="true" />
        <div className="min-w-0">
          {title && <p className="text-[13px] font-semibold text-rose-900 leading-snug">{title}</p>}
          <p
            className={`${title ? 'text-xs text-rose-700 mt-0.5' : 'text-sm font-medium text-rose-900'} wrap-break-word`}
          >
            {detail}
          </p>
        </div>
      </div>
      <OutlinedButton
        tone="danger"
        disabled={isRetrying}
        onClick={onRetry}
        className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium shrink-0 transition-colors"
      >
        <RefreshCw
          className={`h-3.5 w-3.5 ${isRetrying ? 'animate-spin' : ''}`}
          aria-hidden="true"
        />
        <span>{isRetrying ? 'Retrying…' : 'Retry'}</span>
      </OutlinedButton>
    </div>
  );
}
