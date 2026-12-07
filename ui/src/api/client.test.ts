import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { server } from '../mocks/server';
import {
  ApiClientError,
  apiRequest,
  getApiSessionUser,
  ROLE_PERSONAS,
  setApiSessionUser,
} from './client';

describe('API client', () => {
  afterEach(() => {
    setApiSessionUser(ROLE_PERSONAS.DataSteward);
  });

  it('tracks active session user via setApiSessionUser and getApiSessionUser', () => {
    setApiSessionUser(ROLE_PERSONAS.Approver);
    expect(getApiSessionUser()).toEqual(ROLE_PERSONAS.Approver);

    setApiSessionUser(ROLE_PERSONAS.Viewer);
    expect(getApiSessionUser().role).toBe('Viewer');
    expect(getApiSessionUser().username).toBe('pat.viewer');
  });

  it('injects Accept and dev/test role headers on GET requests without Content-Type', async () => {
    setApiSessionUser(ROLE_PERSONAS.Operator);
    let capturedHeaders: Record<string, string | null> = {};

    server.use(
      http.get('/api/v1/test-headers', ({ request }) => {
        capturedHeaders = {
          accept: request.headers.get('Accept'),
          contentType: request.headers.get('Content-Type'),
          role: request.headers.get('X-Unbak-Role'),
          user: request.headers.get('X-Unbak-User'),
        };
        return HttpResponse.json({ ok: true });
      }),
    );

    const res = await apiRequest<{ ok: boolean }>('/api/v1/test-headers');
    expect(res).toEqual({ ok: true });
    expect(capturedHeaders).toEqual({
      accept: 'application/json',
      contentType: null,
      role: 'Operator',
      user: 'riley.operator',
    });
  });

  it('sets default Content-Type for POST/PATCH/DELETE with body and preserves explicit Content-Type', async () => {
    const seenMethods: Array<{ method: string; contentType: string | null }> = [];

    server.use(
      http.post('/api/v1/test-methods', ({ request }) => {
        seenMethods.push({
          method: request.method,
          contentType: request.headers.get('Content-Type'),
        });
        return HttpResponse.json({ created: true }, { status: 201 });
      }),
      http.patch('/api/v1/test-methods', ({ request }) => {
        seenMethods.push({
          method: request.method,
          contentType: request.headers.get('Content-Type'),
        });
        return HttpResponse.json({ patched: true });
      }),
      http.delete('/api/v1/test-methods', ({ request }) => {
        seenMethods.push({
          method: request.method,
          contentType: request.headers.get('Content-Type'),
        });
        return HttpResponse.json({ deleted: true });
      }),
    );

    const postRes = await apiRequest<{ created: boolean }>('/api/v1/test-methods', {
      method: 'POST',
      body: JSON.stringify({ name: 'synthetic-item' }),
    });
    expect(postRes.created).toBe(true);

    const patchRes = await apiRequest<{ patched: boolean }>('/api/v1/test-methods', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/merge-patch+json' },
      body: JSON.stringify({ name: 'synthetic-updated' }),
    });
    expect(patchRes.patched).toBe(true);

    const deleteRes = await apiRequest<{ deleted: boolean }>('/api/v1/test-methods', {
      method: 'DELETE',
    });
    expect(deleteRes.deleted).toBe(true);

    expect(seenMethods).toEqual([
      { method: 'POST', contentType: 'application/json' },
      { method: 'PATCH', contentType: 'application/merge-patch+json' },
      { method: 'DELETE', contentType: null },
    ]);
  });

  it('throws ApiClientError with parsed JSON error code and message on HTTP failure', async () => {
    server.use(
      http.post('/api/v1/test-json-error', () =>
        HttpResponse.json(
          {
            code: 'POLICY_CONFLICT',
            message: 'Draft version was already superseded.',
          },
          { status: 409 },
        ),
      ),
    );

    await expect(
      apiRequest('/api/v1/test-json-error', { method: 'POST', body: '{}' }),
    ).rejects.toMatchObject({
      name: 'ApiClientError',
      status: 409,
      code: 'POLICY_CONFLICT',
      message: 'Draft version was already superseded.',
    });

    try {
      await apiRequest('/api/v1/test-json-error', { method: 'POST', body: '{}' });
      expect.unreachable('Expected apiRequest to throw ApiClientError');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiClientError);
      expect(err).toBeInstanceOf(Error);
    }
  });

  it('falls back to HTTP_ERROR when error response body is not valid JSON', async () => {
    server.use(
      http.get(
        '/api/v1/test-text-error',
        () => new HttpResponse('Upstream gateway timeout', { status: 504 }),
      ),
    );

    await expect(apiRequest('/api/v1/test-text-error')).rejects.toMatchObject({
      name: 'ApiClientError',
      status: 504,
      code: 'HTTP_ERROR',
      message: 'Request failed with status 504',
    });
  });

  it('falls back to HTTP_ERROR and default status message when JSON error fields are missing', async () => {
    server.use(
      http.get('/api/v1/test-empty-json-error', () => HttpResponse.json({}, { status: 500 })),
    );

    await expect(apiRequest('/api/v1/test-empty-json-error')).rejects.toMatchObject({
      name: 'ApiClientError',
      status: 500,
      code: 'HTTP_ERROR',
      message: 'Request failed with status 500',
    });
  });
});
