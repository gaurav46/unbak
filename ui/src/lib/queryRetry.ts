import { ApiClientError } from '../api/client';

/** Maximum number of automatic retries for transient query failures (2 retries = 3 attempts). */
export const MAX_QUERY_RETRIES = 2;

/** Default initial exponential backoff delay in milliseconds (1s, then 2s). */
export const DEFAULT_QUERY_RETRY_BASE_DELAY_MS = 1000;

const MAX_RETRY_DELAY_MS = 4000;

let queryRetryBaseDelayMs = DEFAULT_QUERY_RETRY_BASE_DELAY_MS;

/**
 * Tests shorten the retry backoff instead of waiting on real wall-clock seconds.
 * @testOnly
 */
export function setQueryRetryBaseDelayMs(ms: number): void {
  queryRetryBaseDelayMs = Math.max(0, ms);
}

/**
 * Determine whether an error represents a transient transport or server failure
 * (network disconnect, HTTP 429, HTTP 5xx, or non-aborted fetch error) rather
 * than a terminal client/parse error (such as HTTP 400, 404, 409, or `SyntaxError`).
 */
export function isTransientQueryError(error: unknown): boolean {
  if (error == null) {
    return false;
  }
  if (error instanceof DOMException && error.name === 'AbortError') {
    return false;
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return false;
  }
  if (error instanceof SyntaxError) {
    return false;
  }
  if (error instanceof ApiClientError) {
    return error.status === 0 || error.status === 429 || error.status >= 500;
  }
  return true;
}

/**
 * Determine whether TanStack Query should automatically retry a failed query.
 *
 * Retries transient failures (network errors, HTTP 429, and HTTP 5xx) up to
 * {@link MAX_QUERY_RETRIES} times, while skipping retries for client errors
 * (HTTP 400, 401, 403, 404, 409, 422, etc.), parse errors (`SyntaxError`),
 * and aborted requests.
 */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= MAX_QUERY_RETRIES) {
    return false;
  }
  return isTransientQueryError(error);
}

/** Exponential backoff delay in milliseconds for TanStack Query retries. */
export function queryRetryDelay(attemptIndex: number): number {
  const baseDelayMs =
    import.meta.env.MODE === 'test' ? queryRetryBaseDelayMs : DEFAULT_QUERY_RETRY_BASE_DELAY_MS;
  return Math.min(baseDelayMs * 2 ** attemptIndex, MAX_RETRY_DELAY_MS);
}
