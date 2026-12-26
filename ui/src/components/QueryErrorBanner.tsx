import type { RefObject } from 'react';
import { AlertCircle, AlertTriangle, RefreshCw } from 'lucide-react';
import { errorMessage } from '../api/client';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { OutlinedButton } from './FormControls';
import { useModalFocusContext } from './ModalDialog';

export type QueryErrorBannerTone = 'error' | 'warning';

export interface QueryErrorBannerProps {
  /** Optional DOM `id` applied to the `role="alert"` container (for `aria-describedby` wiring). */
  id?: string;
  /** Query error object from TanStack Query. */
  error: unknown;
  /** Plain-language heading describing what failed to load. */
  title?: string;
  /** Fallback detail message when `error` has no readable message. */
  fallback?: string;
  /** Optional callback invoked when the user clicks Retry (typically `() => void query.refetch()`). When omitted, no Retry button renders. */
  onRetry?: () => void;
  /** True while the failed query is actively refetching. */
  isRetrying?: boolean;
  /** Semantic severity tone. Defaults to `'error'` (rose); use `'warning'` (amber) for partial-failure alerts. */
  tone?: QueryErrorBannerTone;
  /** Renders a slimmer banner layout for inline partial-failure warnings. */
  compact?: boolean;
  /** Optional extra class names for the outer container. */
  className?: string;
  /** Optional `data-testid` for targeted testing. */
  testId?: string;
  /** Optional element to focus when recovery unmounts the banner after Retry. */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

const BANNER_TONE_STYLES: Record<
  QueryErrorBannerTone,
  {
    container: string;
    icon: string;
    title: string;
    detailWithTitle: string;
    detailSolo: string;
    buttonTone: 'danger' | 'warning';
  }
> = {
  error: {
    container: 'border-rose-200 bg-rose-50',
    icon: 'text-rose-600',
    title: 'text-rose-900',
    detailWithTitle: 'text-rose-700',
    detailSolo: 'text-rose-900',
    buttonTone: 'danger',
  },
  warning: {
    container: 'border-amber-300 bg-amber-50',
    icon: 'text-amber-700',
    title: 'text-amber-900',
    detailWithTitle: 'text-amber-800',
    detailSolo: 'text-amber-900',
    buttonTone: 'warning',
  },
};

/**
 * Shared inline query error recovery banner styled with Material 3 semantic error/warning tokens
 * and `OutlinedButton` (WCAG 2.2 SC 1.4.11 >= 3:1 border contrast in light and dark themes).
 */
export function QueryErrorBanner({
  id,
  error,
  title,
  fallback = 'The server did not respond. Your session is still active.',
  onRetry,
  isRetrying = false,
  tone = 'error',
  compact = false,
  className,
  testId,
  returnFocusRef,
}: QueryErrorBannerProps) {
  const modalFocus = useModalFocusContext();
  const armFocusRestore = useDismissFocusRestore({
    returnFocusRef,
    onFallbackFocus: modalFocus?.restoreModalFocus,
    fallbackToMainContent: modalFocus === null,
    restoreOnUnmount: true,
  });

  const handleRetryClick = () => {
    if (isRetrying || !onRetry) return;
    armFocusRestore();
    onRetry();
  };

  const detail = errorMessage(error, fallback);
  const styles = BANNER_TONE_STYLES[tone];
  const Icon = tone === 'warning' ? AlertTriangle : AlertCircle;

  return (
    <div
      id={id}
      role="alert"
      data-testid={testId}
      className={`w-full rounded-lg border flex flex-wrap items-center justify-between gap-3 ${
        compact ? 'px-3.5 py-2' : 'px-4 py-3.5'
      } ${styles.container} ${className ?? ''}`}
    >
      <div className={`flex items-start min-w-0 flex-1 ${compact ? 'gap-2' : 'gap-3'}`}>
        <Icon className={`h-4 w-4 shrink-0 mt-0.5 ${styles.icon}`} aria-hidden="true" />
        <div className="min-w-0">
          {title && (
            <p
              className={`${compact ? 'text-xs' : 'text-[13px]'} font-semibold leading-snug ${styles.title}`}
            >
              {title}
            </p>
          )}
          <p
            className={`${
              title
                ? `text-xs mt-0.5 ${styles.detailWithTitle}`
                : `${compact ? 'text-xs' : 'text-sm'} font-medium ${styles.detailSolo}`
            } wrap-break-word`}
          >
            {detail}
          </p>
        </div>
      </div>
      {onRetry && (
        <OutlinedButton
          tone={styles.buttonTone}
          aria-disabled={isRetrying || undefined}
          aria-busy={isRetrying || undefined}
          onClick={handleRetryClick}
          className={`inline-flex items-center gap-1.5 rounded-lg text-xs font-medium shrink-0 transition-colors ${
            compact ? 'px-2.5 py-1' : 'px-3 py-1.5'
          }`}
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${isRetrying ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          <span>{isRetrying ? 'Retrying…' : 'Retry'}</span>
        </OutlinedButton>
      )}
    </div>
  );
}
