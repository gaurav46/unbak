import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import {
  API_BASE,
  ApiClientError,
  apiCall,
  errorMessage,
  hasBearerToken,
  setBearerToken,
  setUnauthorizedListener,
} from './client';

const CONNECTIONS_URL = `${API_BASE}/connections`;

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
    expect(hasBearerToken()).toBe(true);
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
    expect(errorMessage(error)).toMatch(/endpoint requires one of roles \[operator, admin\]/);
  });

  it('falls back to HTTP_ERROR when the error body has no envelope fields', async () => {
    server.use(http.get(CONNECTIONS_URL, () => HttpResponse.json({}, { status: 502 })));
    await expect(apiCall('get', '/connections')).rejects.toMatchObject({
      status: 502,
      code: 'HTTP_ERROR',
      message: 'Request failed with status 502',
    });
  });

  it('falls back to HTTP_ERROR when the error body is not JSON', async () => {
    server.use(
      http.get(
        CONNECTIONS_URL,
        () => new HttpResponse('<html>bad gateway</html>', { status: 502 }),
      ),
    );
    await expect(apiCall('get', '/connections')).rejects.toMatchObject({
      status: 502,
      code: 'HTTP_ERROR',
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

  it('describes unknown errors with a fallback message', () => {
    expect(errorMessage('nope', 'fallback')).toBe('fallback');
    expect(errorMessage(new Error('boom'))).toBe('boom');
  });
});
