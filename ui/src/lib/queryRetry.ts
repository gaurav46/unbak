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
 * Determine whether TanStack Query should automatically retry a failed query.
 *
 * Retries transient failures (network errors, HTTP 429, and HTTP 5xx) up to
 * {@link MAX_QUERY_RETRIES} times, while skipping retries for client errors
 * (HTTP 400, 401, 403, 404, 422, etc.) and aborted requests.
 */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= MAX_QUERY_RETRIES) {
    return false;
  }
  if (error instanceof DOMException && error.name === 'AbortError') {
    return false;
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return false;
  }
  if (error instanceof ApiClientError) {
    return error.status === 0 || error.status === 429 || error.status >= 500;
  }
  return true;
}

/** Exponential backoff delay in milliseconds for TanStack Query retries. */
export function queryRetryDelay(attemptIndex: number): number {
  return Math.min(queryRetryBaseDelayMs * 2 ** attemptIndex, MAX_RETRY_DELAY_MS);
}
