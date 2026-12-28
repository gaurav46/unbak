import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import {
  API_BASE,
  ApiClientError,
  INVALID_RESPONSE_MESSAGE,
  SERVER_UNREACHABLE_MESSAGE,
  apiCall,
  apiDownload,
  errorMessage,
  getBearerToken,
  setBearerToken,
  setUnauthorizedListener,
} from './client';

const CONNECTIONS_URL = `${API_BASE}/connections`;
const AUDIT_EXPORT_URL = `${API_BASE}/audit/export`;

describe('API client', () => {
  afterEach(() => {
    setBearerToken(null);
    setUnauthorizedListener(null);
  });

  it('sends Accept and the bearer token, and no Content-Type without a body', async () => {
    let seen: Record<string, string | null> = {};
    server.use(
      http.get(CONNECTIONS_URL, ({ request }) => {
        seen = {
          accept: request.headers.get('Accept'),
          auth: request.headers.get('Authorization'),
          contentType: request.headers.get('Content-Type'),
          role: request.headers.get('X-Unbak-Role'),
        };
        return HttpResponse.json([]);
      }),
    );

    setBearerToken('token-123');
    expect(getBearerToken() !== null).toBe(true);
    await expect(apiCall('get', '/connections')).resolves.toEqual([]);
    expect(seen).toEqual({
      accept: 'application/json',
      auth: 'Bearer token-123',
      contentType: null,
      // The dev role headers are gone: the server only honours bearer tokens.
      role: null,
    });
  });

  it('sends JSON bodies with Content-Type and returns the typed result', async () => {
    const session = issueMockSession('riley.operator');
    setBearerToken(session.accessToken);

    const created = await apiCall('post', '/connections', {
      body: { name: 'synthetic-src', kind: 'postgres', config: { host: 'db.synthetic.example' } },
    });
    expect(created).toMatchObject({ name: 'synthetic-src', kind: 'postgres' });
  });

  it('parses the server error envelope into ApiClientError', async () => {
    const session = issueMockSession('pat.viewer');
    setBearerToken(session.accessToken);

    const error = await apiCall('post', '/connections', {
      body: { name: 'x', kind: 'postgres' },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({ status: 403, code: 'forbidden' });
    expect(errorMessage(error)).toMatch(/endpoint requires permission `connections:manage`/);
  });

  it('falls back to HTTP_ERROR when a non-gateway JSON error body has no envelope fields', async () => {
    server.use(http.get(CONNECTIONS_URL, () => HttpResponse.json({}, { status: 500 })));
    await expect(apiCall('get', '/connections')).rejects.toMatchObject({
      status: 500,
      code: 'HTTP_ERROR',
      message: 'Request failed with status 500',
    });
  });

  it('keeps SERVER_UNREACHABLE for empty or non-envelope JSON on 502, 503, and 504 responses', async () => {
    const cases: Array<{ status: 502 | 503 | 504; payload: Record<string, unknown> }> = [
      { status: 502, payload: {} },
      { status: 503, payload: { detail: 'proxy unavailable' } },
      { status: 504, payload: { error: {} } },
    ];

    for (const { status, payload } of cases) {
      server.use(http.get(CONNECTIONS_URL, () => HttpResponse.json(payload, { status })));
      await expect(apiCall('get', '/connections')).rejects.toMatchObject({
        status,
        code: 'SERVER_UNREACHABLE',
        message: SERVER_UNREACHABLE_MESSAGE,
      });
    }
  });

  it('preserves structured JSON error envelopes on 502, 503, and 504 responses', async () => {
    for (const status of [502, 503, 504] as const) {
      server.use(
        http.get(CONNECTIONS_URL, () =>
          HttpResponse.json(
            { error: { code: 'upstream_unavailable', message: `Structured ${status} error` } },
            { status },
          ),
        ),
      );
      await expect(apiCall('get', '/connections')).rejects.toMatchObject({
        status,
        code: 'upstream_unavailable',
        message: `Structured ${status} error`,
      });
    }
  });

  it('formats non-JSON 502, 503, and 504 responses as SERVER_UNREACHABLE', async () => {
    const cases: Array<{ status: number; body: string | null; contentType?: string }> = [
      { status: 502, body: '<html>bad gateway</html>', contentType: 'text/html' },
      { status: 502, body: null },
      {
        status: 503,
        body: '  Upstream gateway temporarily unavailable  \n',
        contentType: 'text/plain; charset=utf-8',
      },
      { status: 504, body: 'Gateway Timeout', contentType: 'text/plain' },
    ];

    for (const { status, body, contentType } of cases) {
      server.use(
        http.get(
          CONNECTIONS_URL,
          () =>
            new HttpResponse(body, {
              status,
              headers: contentType ? { 'Content-Type': contentType } : undefined,
            }),
        ),
      );
      await expect(apiCall('get', '/connections')).rejects.toMatchObject({
        status,
        code: 'SERVER_UNREACHABLE',
        message: SERVER_UNREACHABLE_MESSAGE,
      });
    }
  });

  it('falls back to HTTP_ERROR when a non-gateway error body is HTML', async () => {
    server.use(
      http.get(
        CONNECTIONS_URL,
        () =>
          new HttpResponse('<html>internal server error</html>', {
            status: 500,
            headers: { 'Content-Type': 'text/html' },
          }),
      ),
    );
    await expect(apiCall('get', '/connections')).rejects.toMatchObject({
      status: 500,
      code: 'HTTP_ERROR',
      message: 'Request failed with status 500',
    });
  });

  it('preserves trimmed plain-text error bodies for non-gateway text responses', async () => {
    server.use(
      http.get(
        CONNECTIONS_URL,
        () =>
          new HttpResponse('  Internal error details  \n', {
            status: 500,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          }),
      ),
    );
    await expect(apiCall('get', '/connections')).rejects.toMatchObject({
      status: 500,
      code: 'HTTP_ERROR',
      message: 'Internal error details',
    });
  });

  it('wraps fetch network errors into NETWORK_ERROR with an unreachable message', async () => {
    server.use(http.get(CONNECTIONS_URL, () => HttpResponse.error()));
    await expect(apiCall('get', '/connections')).rejects.toMatchObject({
      status: 0,
      code: 'NETWORK_ERROR',
      message: SERVER_UNREACHABLE_MESSAGE,
    });
  });

  it('rethrows AbortError without wrapping it as NETWORK_ERROR', async () => {
    const controller = new AbortController();
    controller.abort();
    const err = await apiCall('get', '/connections', { signal: controller.signal }).catch(
      (e: unknown) => e,
    );
    expect(err).not.toBeInstanceOf(ApiClientError);
    expect((err as Error).name).toBe('AbortError');
  });

  it('wraps fetch network errors in apiDownload into NETWORK_ERROR', async () => {
    server.use(http.get(AUDIT_EXPORT_URL, () => HttpResponse.error()));
    await expect(apiDownload('get', '/audit/export')).rejects.toMatchObject({
      status: 0,
      code: 'NETWORK_ERROR',
      message: SERVER_UNREACHABLE_MESSAGE,
    });
  });

  it('rethrows AbortError in apiDownload without wrapping it as NETWORK_ERROR', async () => {
    const controller = new AbortController();
    controller.abort();
    const err = await apiDownload('get', '/audit/export', { signal: controller.signal }).catch(
      (e: unknown) => e,
    );
    expect(err).not.toBeInstanceOf(ApiClientError);
    expect((err as Error).name).toBe('AbortError');
  });

  it('returns a JSON validation_error envelope from MSW for invalid UUID path parameters', async () => {
    const session = issueMockSession('casey.admin');
    setBearerToken(session.accessToken);

    await expect(
      apiCall('get', '/connections/{id}/snapshots', { path: { id: 'not-a-uuid' } }),
    ).rejects.toMatchObject({
      status: 422,
      code: 'validation_error',
      message: 'validation error: invalid path parameter format',
    });
  });

  it('notifies the unauthorized listener on 401 only for authenticated requests', async () => {
    const listener = vi.fn();
    setUnauthorizedListener(listener);

    await expect(apiCall('get', '/connections')).rejects.toMatchObject({ status: 401 });
    expect(listener).not.toHaveBeenCalled();

    setBearerToken('expired-token');
    await expect(apiCall('get', '/connections')).rejects.toMatchObject({
      status: 401,
      code: 'unauthorized',
    });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('returns undefined for 204 and 205 responses without reading a body', async () => {
    for (const status of [204, 205] as const) {
      server.use(http.get(CONNECTIONS_URL, () => new HttpResponse(null, { status })));
      await expect(apiCall('get', '/connections')).resolves.toBeUndefined();
    }
  });

  it('rejects non-JSON 2xx responses with a structured INVALID_RESPONSE error', async () => {
    const cases: Array<{ body: string; contentType: string }> = [
      { body: '<!doctype html><html><body>Login</body></html>', contentType: 'text/html' },
      { body: '<html>proxy fallback</html>', contentType: 'text/html; charset=utf-8' },
      { body: 'ok', contentType: 'text/plain' },
    ];

    for (const { body, contentType } of cases) {
      server.use(
        http.get(
          CONNECTIONS_URL,
          () =>
            new HttpResponse(body, {
              status: 200,
              headers: { 'Content-Type': contentType },
            }),
        ),
      );
      const err = await apiCall('get', '/connections').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiClientError);
      expect(err).toMatchObject({
        status: 200,
        code: 'INVALID_RESPONSE',
        message: INVALID_RESPONSE_MESSAGE,
      });
    }
  });

  it('rejects malformed 2xx JSON bodies with INVALID_RESPONSE', async () => {
    const cases: Array<{ body: string; contentType?: string }> = [
      { body: '{not-valid-json', contentType: 'application/json' },
      { body: '', contentType: 'application/json; charset=utf-8' },
      { body: '<html>fallback without content-type</html>' },
    ];

    for (const { body, contentType } of cases) {
      server.use(
        http.get(CONNECTIONS_URL, () => {
          const response = new HttpResponse(body, {
            status: 200,
            headers: contentType ? { 'Content-Type': contentType } : undefined,
          });
          if (!contentType) {
            response.headers.delete('Content-Type');
          }
          return response;
        }),
      );
      await expect(apiCall('get', '/connections')).rejects.toMatchObject({
        status: 200,
        code: 'INVALID_RESPONSE',
        message: INVALID_RESPONSE_MESSAGE,
      });
    }
  });

  it('accepts JSON media types with parameters, +json suffixes, or missing Content-Type headers', async () => {
    const cases: Array<{ contentType?: string }> = [
      { contentType: 'application/json; charset=utf-8' },
      { contentType: 'application/problem+json' },
      { contentType: 'application/vnd.api+json; charset=utf-8' },
      {},
    ];

    for (const { contentType } of cases) {
      server.use(
        http.get(CONNECTIONS_URL, () => {
          const response = new HttpResponse('[]', {
            status: 200,
            headers: contentType ? { 'Content-Type': contentType } : undefined,
          });
          if (!contentType) {
            response.headers.delete('Content-Type');
          }
          return response;
        }),
      );
      await expect(apiCall('get', '/connections')).resolves.toEqual([]);
    }
  });

  it('honors bearerTokenOverride and skipUnauthorizedHandler in apiDownload', async () => {
    const seenAuthHeaders: Array<string | null> = [];
    const listener = vi.fn();
    setUnauthorizedListener(listener);

    server.use(
      http.get(AUDIT_EXPORT_URL, ({ request }) => {
        seenAuthHeaders.push(request.headers.get('Authorization'));
        return new HttpResponse('id,action\n', {
          status: 200,
          headers: { 'Content-Type': 'text/csv' },
        });
      }),
    );

    // Override works even when no module-level token is set.
    await apiDownload('get', '/audit/export', { bearerTokenOverride: 'override-only-token' });
    // Override takes precedence over the module-level token.
    setBearerToken('module-token');
    await apiDownload('get', '/audit/export', { bearerTokenOverride: 'override-token' });
    expect(seenAuthHeaders).toEqual(['Bearer override-only-token', 'Bearer override-token']);

    server.use(
      http.get(AUDIT_EXPORT_URL, () =>
        HttpResponse.json(
          { error: { code: 'unauthorized', message: 'Expired token' } },
          { status: 401 },
        ),
      ),
    );

    // skipUnauthorizedHandler suppresses the global 401 listener.
    await expect(
      apiDownload('get', '/audit/export', { skipUnauthorizedHandler: true }),
    ).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
    expect(listener).not.toHaveBeenCalled();

    // Authenticated 401 without skipUnauthorizedHandler invokes the listener.
    await expect(apiDownload('get', '/audit/export')).rejects.toMatchObject({
      status: 401,
      code: 'unauthorized',
    });
    expect(listener).toHaveBeenCalledTimes(1);

    // bearerTokenOverride counts as an active token for 401 handling when module token is cleared.
    setBearerToken(null);
    await expect(
      apiDownload('get', '/audit/export', { bearerTokenOverride: 'expired-override' }),
    ).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
    expect(listener).toHaveBeenCalledTimes(2);

    // Unauthenticated 401 does not invoke the listener.
    await expect(apiDownload('get', '/audit/export')).rejects.toMatchObject({
      status: 401,
      code: 'unauthorized',
    });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('describes unknown errors with a fallback message and formats fetch network errors', () => {
    expect(errorMessage('nope', 'fallback')).toBe('fallback');
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage(new TypeError('Failed to fetch'))).toBe(SERVER_UNREACHABLE_MESSAGE);
    expect(errorMessage(new TypeError('NetworkError when attempting to fetch resource.'))).toBe(
      SERVER_UNREACHABLE_MESSAGE,
    );
    expect(errorMessage(new TypeError('Load failed'))).toBe(SERVER_UNREACHABLE_MESSAGE);
  });

  it('enforces Iceberg object_store_url validation parity in MSW POST /sinks and PATCH /sinks/{id}', async () => {
    const session = issueMockSession('riley.operator');
    setBearerToken(session.accessToken);

    // POST /sinks rejects Iceberg sinks missing or blank object_store_url.
    for (const badPayload of [
      { name: 'bad-ice-missing', kind: 'iceberg', config: { namespace: 'claims' } },
      {
        name: 'bad-ice-case',
        kind: '  ICEBERG ',
        object_store_url: null,
        config: { namespace: 'claims' },
      },
      {
        name: 'bad-ice-blank',
        kind: 'iceberg',
        object_store_url: '   ',
        config: { namespace: 'claims' },
      },
    ]) {
      await expect(apiCall('post', '/sinks', { body: badPayload })).rejects.toMatchObject({
        status: 422,
        code: 'validation_error',
      });
    }

    // Non-Iceberg sinks keep object_store_url optional.
    const chSink = await apiCall('post', '/sinks', {
      body: {
        name: 'msw-ch-sink',
        kind: 'clickhouse',
        config: { endpoint: 'https://ch.example.invalid:8443', database: 'analytics' },
      },
    });
    expect(chSink.object_store_url).toBeNull();

    // Switching a ClickHouse sink to Iceberg without object_store_url fails without mutating it.
    await expect(
      apiCall('patch', '/sinks/{id}', {
        path: { id: chSink.id },
        body: { name: 'should-not-stick', kind: '  Iceberg ' },
      }),
    ).rejects.toMatchObject({ status: 422, code: 'validation_error' });
    const afterFailedSwitch = (await apiCall('get', '/sinks')).find((s) => s.id === chSink.id);
    expect(afterFailedSwitch).toMatchObject({ name: 'msw-ch-sink', kind: 'clickhouse' });

    // Creating an Iceberg sink with s3a:// succeeds, metadata-only PATCH preserves it, clearing fails.
    const iceSink = await apiCall('post', '/sinks', {
      body: {
        name: 'msw-iceberg-sink',
        kind: 'iceberg',
        object_store_url: 's3a://synthetic-warehouse/iceberg/',
        config: { namespace: 'claims' },
      },
    });
    expect(iceSink.object_store_url).toBe('s3a://synthetic-warehouse/iceberg/');

    const renamed = await apiCall('patch', '/sinks/{id}', {
      path: { id: iceSink.id },
      body: { name: 'msw-iceberg-sink-renamed' },
    });
    expect(renamed.object_store_url).toBe('s3a://synthetic-warehouse/iceberg/');

    await expect(
      apiCall('patch', '/sinks/{id}', {
        path: { id: iceSink.id },
        body: { object_store_url: null },
      }),
    ).rejects.toMatchObject({ status: 422, code: 'validation_error' });

    const afterFailedClear = (await apiCall('get', '/sinks')).find((s) => s.id === iceSink.id);
    expect(afterFailedClear?.object_store_url).toBe('s3a://synthetic-warehouse/iceberg/');
  });
});
