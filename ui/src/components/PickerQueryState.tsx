import { useCallback, useId, useMemo, useRef, type ReactNode, type RefObject } from 'react';
import { LoaderCircle } from 'lucide-react';
import { Select, mergeDescribedBy, type SelectProps } from './FormControls';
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

export interface PickerQueryLike {
  isLoading: boolean;
  error: unknown;
  isFetching: boolean;
  refetch: () => unknown;
}

export function usePickerQueryStatus(query: PickerQueryLike, enabled?: true): PickerQueryStatus;
export function usePickerQueryStatus(query: PickerQueryLike, enabled: false): undefined;
export function usePickerQueryStatus(
  query: PickerQueryLike,
  enabled: boolean,
): PickerQueryStatus | undefined;
export function usePickerQueryStatus(
  query: PickerQueryLike,
  enabled = true,
): PickerQueryStatus | undefined {
  const { isLoading, error, isFetching, refetch } = query;
  return useMemo<PickerQueryStatus | undefined>(
    () =>
      enabled
        ? {
            isLoading,
            error,
            isFetching,
            onRetry: () => void refetch(),
          }
        : undefined,
    [enabled, isLoading, error, isFetching, refetch],
  );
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
  /** Optional DOM `id` applied to the compact `QueryErrorBanner` for `aria-describedby` wiring. */
  errorId?: string;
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
  /** Optional element to focus when recovery unmounts the compact error banner after Retry. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Ready picker control rendered only when `!isLoading && !error && !(isEmpty && emptyContent)`. */
  children: ReactNode;
}

/**
 * Shared inline query state boundary for secondary configuration pickers (secrets, pipelines,
 * transform presets, tokenization keys, and directory lookups).
 *
 * Enforces mutually exclusive state rendering in strict order:
 * 1. Loading (`role="status"` via `LoadingStatus`)
 * 2. Error (`role="alert"` with optional Retry via compact `QueryErrorBanner`, plus optional `fallbackContent`)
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
  errorId,
  emptyContent,
  fallbackContent,
  className,
  loadingClassName,
  errorTestId,
  loadingTestId,
  returnFocusRef,
  children,
}: PickerQueryStateProps) {
  let content: ReactNode = null;

  if (!isLoading) {
    if (error) {
      const banner = (
        <QueryErrorBanner
          id={errorId}
          compact
          error={error}
          title={errorTitle}
          fallback={errorFallback}
          onRetry={onRetry}
          isRetrying={isFetching}
          testId={errorTestId}
          returnFocusRef={returnFocusRef}
        />
      );

      if (fallbackContent !== undefined) {
        content = (
          <div className={`space-y-1.5 ${className ?? ''}`.trim()}>
            {fallbackContent}
            {banner}
          </div>
        );
      } else if (className) {
        content = <div className={className}>{banner}</div>;
      } else {
        content = banner;
      }
    } else if (isEmpty && emptyContent !== undefined) {
      content = emptyContent;
    } else {
      content = children;
    }
  }

  return (
    <>
      <LoadingStatus
        active={isLoading}
        testId={loadingTestId}
        className={`flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600 ${
          loadingClassName ?? ''
        } ${className ?? ''}`.trim()}
      >
        <LoaderCircle
          className="h-3.5 w-3.5 animate-spin text-indigo-600 shrink-0"
          aria-hidden="true"
        />
        <span>{loadingLabel}</span>
      </LoadingStatus>
      {content}
    </>
  );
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
  /** Optional DOM `id` applied to the compact `QueryErrorBanner` for `aria-describedby` wiring. */
  errorId?: string;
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

const NOOP = () => {};

/**
 * Convenience wrapper combining `PickerQueryState` with the shared `Select` form control.
 *
 * Keeps a labeled native `<Select>` mounted during loading and empty-value error states so
 * external `<label htmlFor>` associations remain valid (WCAG 2.2 SC 1.3.1), and restores
 * keyboard focus directly to the recovered `<Select>` after Retry (WCAG 2.2 SC 2.4.3).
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
  errorId,
  emptyContent,
  fallbackContent,
  stateClassName,
  loadingClassName,
  errorTestId,
  loadingTestId,
  children,
  ref: externalRef,
  className,
  disabled,
  value,
  defaultValue,
  onChange,
  'aria-busy': ariaBusy,
  'aria-describedby': ariaDescribedBy,
  ...placeholderSelectProps
}: QueryBackedSelectProps) {
  const internalSelectRef = useRef<HTMLSelectElement | null>(null);
  const generatedId = useId();
  const resolvedLoadingLabel = loadingLabel ?? 'Loading…';

  const setSelectRef = useCallback(
    (node: HTMLSelectElement | null) => {
      internalSelectRef.current = node;
      if (typeof externalRef === 'function') {
        const cleanup = externalRef(node);
        if (typeof cleanup === 'function') {
          return () => {
            internalSelectRef.current = null;
            cleanup();
          };
        }
        return undefined;
      }
      if (externalRef) {
        externalRef.current = node;
      }
      return undefined;
    },
    [externalRef],
  );

  const isErrorWithFallback = !isLoading && Boolean(error) && fallbackContent !== undefined;
  const isEmptyWithContent = !isLoading && !error && Boolean(isEmpty) && emptyContent !== undefined;
  const errorBannerId =
    !isLoading && Boolean(error) ? (errorId ?? `${generatedId}-error`) : undefined;

  if (isErrorWithFallback || isEmptyWithContent) {
    return (
      <PickerQueryState
        isLoading={false}
        error={error}
        isFetching={isFetching}
        onRetry={onRetry}
        isEmpty={isEmpty}
        loadingLabel={resolvedLoadingLabel}
        errorTitle={errorTitle}
        errorFallback={errorFallback}
        errorId={errorBannerId}
        emptyContent={emptyContent}
        fallbackContent={fallbackContent}
        className={stateClassName}
        loadingClassName={loadingClassName}
        errorTestId={errorTestId}
        loadingTestId={loadingTestId}
        returnFocusRef={internalSelectRef}
      >
        {null}
      </PickerQueryState>
    );
  }

  const isDisabledError = !isLoading && Boolean(error);
  const effectiveDescribedBy = isDisabledError
    ? mergeDescribedBy(ariaDescribedBy, errorBannerId)
    : mergeDescribedBy(ariaDescribedBy);
  const isPlaceholder = Boolean(isLoading) || isDisabledError;
  const selectClassName =
    className && /\bw-full\b/.test(className) ? className : `w-full ${className ?? ''}`.trim();

  return (
    <div
      className={
        `${isLoading || isDisabledError ? 'space-y-1.5 ' : ''}${stateClassName ?? ''}`.trim() ||
        undefined
      }
    >
      <Select
        {...placeholderSelectProps}
        ref={setSelectRef}
        disabled={isPlaceholder ? true : disabled}
        aria-busy={isLoading ? 'true' : ariaBusy}
        aria-describedby={effectiveDescribedBy}
        value={isPlaceholder ? (value !== undefined ? '' : undefined) : value}
        defaultValue={
          isPlaceholder ? (value === undefined ? defaultValue : undefined) : defaultValue
        }
        onChange={isPlaceholder ? (value !== undefined ? (onChange ?? NOOP) : undefined) : onChange}
        className={selectClassName}
      >
        {isLoading ? (
          <option value="">{resolvedLoadingLabel}</option>
        ) : isDisabledError ? (
          <option value="">Unavailable</option>
        ) : (
          children
        )}
      </Select>
      <PickerQueryState
        isLoading={isLoading}
        error={error}
        isFetching={isFetching}
        onRetry={onRetry}
        loadingLabel={resolvedLoadingLabel}
        errorTitle={errorTitle}
        errorFallback={errorFallback}
        errorId={errorBannerId}
        loadingClassName={loadingClassName}
        errorTestId={errorTestId}
        loadingTestId={loadingTestId}
        returnFocusRef={internalSelectRef}
      >
        {null}
      </PickerQueryState>
    </div>
  );
}
