import type { ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { Select, type SelectProps } from './FormControls';
import { LoadingStatus } from './LiveStatusRegion';
import { QueryErrorBanner } from './QueryErrorBanner';

export interface PickerQueryStatus {
  /** True while the backing query is performing its initial load. */
  isLoading?: boolean;
  /** Query error object, if the lookup request failed. */
  error?: unknown;
  /** True while the backing query is actively refetching (e.g. during Retry). */
  isFetching?: boolean;
  /** Retry handler invoked when the user clicks Retry. */
  onRetry?: () => void;
}

export interface PickerQueryStateProps extends PickerQueryStatus {
  /** True when loaded data is empty and `emptyContent` should render instead of `children`. */
  isEmpty?: boolean;
  /** Accessible loading status text. Defaults to `"Loading…"`. */
  loadingLabel?: string;
  /** Plain-language heading for the compact `QueryErrorBanner`. */
  errorTitle?: string;
  /** Fallback detail message when `error` has no readable message. */
  errorFallback?: string;
  /** Empty-state view rendered only when `!isLoading && !error && isEmpty`. */
  emptyContent?: ReactNode;
  /** Optional fallback control rendered above the compact error banner when the lookup fails. */
  fallbackContent?: ReactNode;
  /** Optional extra class names for the loading/error wrapper container. */
  className?: string;
  /** Optional extra class names for the `LoadingStatus` element. */
  loadingClassName?: string;
  /** Optional `data-testid` applied to the compact `QueryErrorBanner`. */
  errorTestId?: string;
  /** Optional `data-testid` applied to the `LoadingStatus` container. */
  loadingTestId?: string;
  /** Ready picker control rendered only when `!isLoading && !error && !(isEmpty && emptyContent)`. */
  children: ReactNode;
}

/**
 * Shared inline query state boundary for secondary configuration pickers (secrets, pipelines,
 * transform presets, tokenization keys, and directory lookups).
 *
 * Enforces mutually exclusive state rendering in strict order:
 * 1. Loading (`role="status"` via `LoadingStatus`)
 * 2. Error (`role="alert"` with Retry via compact `QueryErrorBanner`, plus optional `fallbackContent`)
 * 3. Empty (`emptyContent`, only when `!isLoading && !error && isEmpty`)
 * 4. Ready picker control (`children`)
 */
export function PickerQueryState({
  isLoading = false,
  error,
  isFetching = false,
  onRetry,
  isEmpty = false,
  loadingLabel = 'Loading…',
  errorTitle,
  errorFallback,
  emptyContent,
  fallbackContent,
  className,
  loadingClassName,
  errorTestId,
  loadingTestId,
  children,
}: PickerQueryStateProps) {
  if (isLoading) {
    return (
      <LoadingStatus
        testId={loadingTestId}
        className={`flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600 ${
          loadingClassName ?? ''
        } ${className ?? ''}`.trim()}
      >
        <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600 shrink-0" aria-hidden="true" />
        <span>{loadingLabel}</span>
      </LoadingStatus>
    );
  }

  if (error) {
    const banner = (
      <QueryErrorBanner
        compact
        error={error}
        title={errorTitle}
        fallback={errorFallback}
        onRetry={onRetry ?? (() => {})}
        isRetrying={isFetching}
        testId={errorTestId}
      />
    );

    if (fallbackContent !== undefined) {
      return (
        <div className={`space-y-1.5 ${className ?? ''}`.trim()}>
          {fallbackContent}
          {banner}
        </div>
      );
    }

    if (className) {
      return <div className={className}>{banner}</div>;
    }

    return banner;
  }

  if (isEmpty && emptyContent !== undefined) {
    return <>{emptyContent}</>;
  }

  return <>{children}</>;
}

export interface QueryBackedSelectProps extends SelectProps, PickerQueryStatus {
  /** True when loaded data is empty and `emptyContent` should render instead of `<Select>`. */
  isEmpty?: boolean;
  /** Accessible loading status text. Defaults to `"Loading…"`. */
  loadingLabel?: string;
  /** Plain-language heading for the compact `QueryErrorBanner`. */
  errorTitle?: string;
  /** Fallback detail message when `error` has no readable message. */
  errorFallback?: string;
  /** Empty-state view rendered only when `!isLoading && !error && isEmpty`. */
  emptyContent?: ReactNode;
  /** Optional fallback control rendered above the compact error banner when the lookup fails. */
  fallbackContent?: ReactNode;
  /** Optional class names applied to the `PickerQueryState` loading/error container. */
  stateClassName?: string;
  /** Optional class names applied to the `LoadingStatus` element. */
  loadingClassName?: string;
  /** Optional `data-testid` applied to the compact `QueryErrorBanner`. */
  errorTestId?: string;
  /** Optional `data-testid` applied to the `LoadingStatus` container. */
  loadingTestId?: string;
}

/**
 * Convenience wrapper combining `PickerQueryState` with the shared `Select` form control.
 */
export function QueryBackedSelect({
  isLoading,
  error,
  isFetching,
  onRetry,
  isEmpty,
  loadingLabel,
  errorTitle,
  errorFallback,
  emptyContent,
  fallbackContent,
  stateClassName,
  loadingClassName,
  errorTestId,
  loadingTestId,
  children,
  ...selectProps
}: QueryBackedSelectProps) {
  return (
    <PickerQueryState
      isLoading={isLoading}
      error={error}
      isFetching={isFetching}
      onRetry={onRetry}
      isEmpty={isEmpty}
      loadingLabel={loadingLabel}
      errorTitle={errorTitle}
      errorFallback={errorFallback}
      emptyContent={emptyContent}
      fallbackContent={fallbackContent}
      className={stateClassName}
      loadingClassName={loadingClassName}
      errorTestId={errorTestId}
      loadingTestId={loadingTestId}
    >
      <Select {...selectProps}>{children}</Select>
    </PickerQueryState>
  );
}
