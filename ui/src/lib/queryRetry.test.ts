import { afterEach, describe, expect, it } from 'vitest';
import { ApiClientError } from '../api/client';
import {
  DEFAULT_QUERY_RETRY_BASE_DELAY_MS,
  isTransientQueryError,
  MAX_QUERY_RETRIES,
  queryRetryDelay,
  setQueryRetryBaseDelayMs,
  shouldRetryQuery,
} from './queryRetry';

describe('queryRetry', () => {
  afterEach(() => {
    setQueryRetryBaseDelayMs(10);
  });

  it('classifies network, HTTP 429, and HTTP 5xx errors as transient and 4xx/aborts/nullish as non-transient', () => {
    for (const status of [0, 429, 500, 502, 503, 504]) {
      expect(
        isTransientQueryError(new ApiClientError(status, 'HTTP_ERROR', `status ${status}`)),
      ).toBe(true);
    }
    expect(isTransientQueryError(new TypeError('Failed to fetch'))).toBe(true);

    for (const status of [400, 401, 403, 404, 409, 422]) {
      expect(
        isTransientQueryError(new ApiClientError(status, 'client_error', `status ${status}`)),
      ).toBe(false);
    }
    expect(
      isTransientQueryError(new DOMException('The operation was aborted.', 'AbortError')),
    ).toBe(false);
    expect(isTransientQueryError(null)).toBe(false);
    expect(isTransientQueryError(undefined)).toBe(false);
  });

  it('retries transient HTTP 429 and 5xx errors up to MAX_QUERY_RETRIES times', () => {
    for (const status of [429, 500, 502, 503, 504]) {
      const err = new ApiClientError(status, 'HTTP_ERROR', `status ${status}`);
      expect(shouldRetryQuery(0, err)).toBe(true);
      expect(shouldRetryQuery(1, err)).toBe(true);
      expect(shouldRetryQuery(MAX_QUERY_RETRIES, err)).toBe(false);
    }
  });

  it('retries network errors up to MAX_QUERY_RETRIES times', () => {
    const networkErr = new TypeError('Failed to fetch');
    expect(shouldRetryQuery(0, networkErr)).toBe(true);
    expect(shouldRetryQuery(1, networkErr)).toBe(true);
    expect(shouldRetryQuery(MAX_QUERY_RETRIES, networkErr)).toBe(false);

    const wrappedNetworkErr = new ApiClientError(0, 'NETWORK_ERROR', 'unreachable');
    expect(shouldRetryQuery(0, wrappedNetworkErr)).toBe(true);
    expect(shouldRetryQuery(1, wrappedNetworkErr)).toBe(true);
    expect(shouldRetryQuery(MAX_QUERY_RETRIES, wrappedNetworkErr)).toBe(false);
  });

  it('does not retry 4xx client errors, parse errors, INVALID_RESPONSE, or aborted requests', () => {
    for (const status of [400, 401, 403, 404, 409, 422]) {
      const err = new ApiClientError(status, 'client_error', `status ${status}`);
      expect(shouldRetryQuery(0, err)).toBe(false);
    }
    const syntaxErr = new SyntaxError('Unexpected token < in JSON at position 0');
    expect(isTransientQueryError(syntaxErr)).toBe(false);
    expect(shouldRetryQuery(0, syntaxErr)).toBe(false);

    const invalidResponseErr = new ApiClientError(
      200,
      'INVALID_RESPONSE',
      'Received an unexpected response from unbak-server.',
    );
    expect(isTransientQueryError(invalidResponseErr)).toBe(false);
    expect(shouldRetryQuery(0, invalidResponseErr)).toBe(false);

    const abortErr = new DOMException('The operation was aborted.', 'AbortError');
    expect(shouldRetryQuery(0, abortErr)).toBe(false);
  });

  it('computes capped exponential backoff delays', () => {
    setQueryRetryBaseDelayMs(DEFAULT_QUERY_RETRY_BASE_DELAY_MS);
    expect(queryRetryDelay(0)).toBe(1000);
    expect(queryRetryDelay(1)).toBe(2000);
    expect(queryRetryDelay(2)).toBe(4000);
    expect(queryRetryDelay(5)).toBe(4000);
  });
});
