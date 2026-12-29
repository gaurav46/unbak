import type { ReactNode } from 'react';
import { QueryErrorBanner } from './QueryErrorBanner';
import { SkeletonCardGrid, SkeletonListRows, SkeletonTableRows } from './Skeleton';

export type AsyncSectionLoadingVariant = 'cards' | 'table' | 'list' | 'compact';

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
  /** Skeleton preset matching the loaded layout when `loadingContent` is omitted. Defaults to `'compact'`. */
  loadingVariant?: AsyncSectionLoadingVariant;
  /** Number of skeleton cards or rows rendered by the preset. */
  loadingCount?: number;
  /** Optional custom loading view (must preserve `role="status"` when replacing default). */
  loadingContent?: ReactNode;
  /** Optional extra class names for the default skeleton container. */
  loadingClassName?: string;
  /** Plain-language heading for `QueryErrorBanner`. */
  errorTitle?: string;
  /** Fallback detail message when `error` has no readable message. */
  errorFallback?: string;
  /** Optional custom error view (e.g. secondary panel sharing an already-alerted query). */
  errorContent?: ReactNode;
  /** Optional extra class names for the `QueryErrorBanner` wrapper. */
  errorClassName?: string;
  /** Optional `data-testid` forwarded to `QueryErrorBanner`. */
  errorTestId?: string;
  /** Renders a slimmer `QueryErrorBanner` layout for nested sub-panels. */
  errorCompact?: boolean;
  /** Empty-state view rendered when `!isLoading && !error && isEmpty`. */
  empty?: ReactNode;
  /** Loaded content rendered only when `!isLoading && !error && !isEmpty`. */
  children: ReactNode;
}

/**
 * Shared async state boundary enforcing a strict, mutually exclusive state order:
 * 1. Loading (`role="status"` via `LoadingStatus` skeleton preset or `loadingContent`)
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
  loadingVariant = 'compact',
  loadingCount,
  loadingContent,
  loadingClassName,
  errorTitle,
  errorFallback,
  errorContent,
  errorClassName,
  errorTestId,
  errorCompact = false,
  empty,
  children,
}: AsyncSectionProps) {
  if (isLoading) {
    if (loadingContent !== undefined) {
      return <>{loadingContent}</>;
    }
    switch (loadingVariant) {
      case 'cards':
        return (
          <SkeletonCardGrid
            count={loadingCount ?? 4}
            label={loadingLabel}
            className={loadingClassName}
          />
        );
      case 'table':
        return (
          <SkeletonTableRows
            rows={loadingCount ?? 5}
            label={loadingLabel}
            showHeader
            framed
            className={loadingClassName}
          />
        );
      case 'list':
        return (
          <SkeletonListRows
            rows={loadingCount ?? 4}
            label={loadingLabel}
            className={loadingClassName}
          />
        );
      case 'compact':
        return (
          <SkeletonListRows
            rows={loadingCount ?? 3}
            compact
            label={loadingLabel}
            className={loadingClassName}
          />
        );
      default: {
        const _exhaustive: never = loadingVariant;
        return _exhaustive;
      }
    }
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
          onRetry={onRetry}
          isRetrying={isRetrying}
          compact={errorCompact}
          testId={errorTestId}
        />
      </div>
    );
  }

  if (isEmpty && empty !== undefined) {
    return <>{empty}</>;
  }

  return <>{children}</>;
}
