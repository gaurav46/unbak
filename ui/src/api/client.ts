import type { paths } from './generated/schema';

/**
 * The one place the UI names the control-plane API prefix.
 *
 * The server serves its API unversioned under `/api` (pre-1.0; the OpenAPI spec is the contract).
 * If the API is ever versioned, change this constant and regenerate the spec; nothing else in
 * `ui/src` may contain an `/api/` literal (enforced by `src/api/contract.test.ts`).
 */
export const API_BASE = '/api';

type SpecPath = keyof paths;

/** A route template relative to {@link API_BASE}, e.g. `/connections/{id}/snapshots`. */
export type ApiRoute = SpecPath extends infer P
  ? P extends `${typeof API_BASE}${infer Rest}`
    ? Rest
    : never
  : never;

type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

type PathItem<R extends ApiRoute> = paths[`${typeof API_BASE}${R}`];

/** The HTTP methods the server actually implements for a route. */
export type MethodOf<R extends ApiRoute> = {
  [M in HttpMethod]: [PathItem<R>[M]] extends [undefined] ? never : M;
}[HttpMethod];

export type Operation<R extends ApiRoute, M extends MethodOf<R>> = NonNullable<PathItem<R>[M]>;

type JsonContent<T> = T extends { content: { 'application/json': infer Body } } ? Body : never;

type SuccessStatus = 200 | 201 | 202;

export type SuccessBody<Op> = Op extends { responses: infer Responses }
  ? JsonContent<Responses[Extract<keyof Responses, SuccessStatus>]>
  : never;

type RequestBodyOf<Op> = Op extends { requestBody?: infer RB }
  ? JsonContent<NonNullable<RB>>
  : never;

type ParamsOf<Op, Where extends 'path' | 'query'> = Op extends {
  parameters: { [K in Where]?: infer P };
}
  ? NonNullable<P>
  : never;

export interface ApiCallOptions<Op> {
  path?: ParamsOf<Op, 'path'>;
  query?: ParamsOf<Op, 'query'>;
  body?: RequestBodyOf<Op>;
  signal?: AbortSignal;
  /** Skip triggering the global 401 unauthorized session-expiry listener for this request. */
  skipUnauthorizedHandler?: boolean;
  /** Override the module-level bearer token for this single request (used for best-effort logout). */
  bearerTokenOverride?: string;
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
  }
}

// The bearer token lives in memory only: it is never written to localStorage or sessionStorage,
// so a reload or a new tab signs the user out.
let bearerToken: string | null = null;
let activeWorkspaceId: string | null = null;
let unauthorizedListener: (() => void) | null = null;

export const WORKSPACE_HEADER = 'X-Unbak-Workspace';

export function setBearerToken(token: string | null): void {
  bearerToken = token;
}

export function getBearerToken(): string | null {
  return bearerToken;
}

export function setActiveWorkspaceId(workspaceId: string | null): void {
  activeWorkspaceId = workspaceId;
}

export function getActiveWorkspaceId(): string | null {
  return activeWorkspaceId;
}

/** Called when the server answers 401 to an authenticated request (expired or revoked token). */
export function setUnauthorizedListener(listener: (() => void) | null): void {
  unauthorizedListener = listener;
}

/** Build the same-origin `ws:`/`wss:` URL for a WebSocket route under {@link API_BASE}. */
export function buildWsUrl(
  route: '/events/ws',
  locationLike?: Pick<Location, 'protocol' | 'host'>,
): string {
  const loc = locationLike ?? window.location;
  const scheme = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${loc.host}${API_BASE}${route}`;
}

/** Expand a route template (`/runs/{id}`) into a full URL path with encoded parameters. */
export function buildApiUrl(
  route: string,
  pathParams?: Record<string, string | number>,
  query?: Record<
    string,
    string | number | boolean | readonly (string | number | boolean)[] | undefined
  >,
): string {
  const expanded = route.replace(/\{([^}]+)\}/g, (_, name: string) => {
    const value = pathParams?.[name];
    if (value === undefined) {
      throw new Error(`Missing path parameter "${name}" for route ${route}`);
    }
    return encodeURIComponent(String(value));
  });
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        search.append(key, String(item));
      }
    } else {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return `${API_BASE}${expanded}${qs ? `?${qs}` : ''}`;
}

interface ErrorEnvelopeShape {
  error?: { code?: unknown; message?: unknown };
}

const MAX_PLAIN_TEXT_ERROR_CHARS = 500;
const GATEWAY_UNREACHABLE_STATUSES = new Set([502, 503, 504]);

export const SERVER_UNREACHABLE_MESSAGE =
  'Cannot reach unbak-server. Verify that the server is running and try again.';

export const INVALID_RESPONSE_MESSAGE =
  'Received an unexpected response from unbak-server. Verify that the server is running and try again.';

function isJsonMediaType(contentType: string): boolean {
  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (mediaType === 'application/json') {
    return true;
  }
  const slashIndex = mediaType.indexOf('/');
  return slashIndex > 0 && mediaType.endsWith('+json') && mediaType.length > slashIndex + 6;
}

function isHtmlBody(text: string, contentType: string | null): boolean {
  if (contentType && contentType.toLowerCase().includes('text/html')) {
    return true;
  }
  return /^<(?:!doctype|html|head|body)\b/i.test(text);
}

function isAbortError(error: unknown): boolean {
  return (error instanceof DOMException || error instanceof Error) && error.name === 'AbortError';
}

function isFetchNetworkError(error: unknown): boolean {
  return error instanceof TypeError && /fetch|network|load failed/i.test(error.message);
}

async function fetchOrNetworkError(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    if (isAbortError(err)) {
      throw err;
    }
    throw new ApiClientError(0, 'NETWORK_ERROR', SERVER_UNREACHABLE_MESSAGE);
  }
}

async function toClientError(response: Response): Promise<ApiClientError> {
  const isGatewayUnreachable = GATEWAY_UNREACHABLE_STATUSES.has(response.status);
  let code = isGatewayUnreachable ? 'SERVER_UNREACHABLE' : 'HTTP_ERROR';
  let message = isGatewayUnreachable
    ? SERVER_UNREACHABLE_MESSAGE
    : `Request failed with status ${response.status}`;
  let rawText: string;
  try {
    rawText = (await response.text()).trim();
  } catch {
    return new ApiClientError(response.status, code, message);
  }

  if (rawText.length === 0) {
    return new ApiClientError(response.status, code, message);
  }

  try {
    const body = JSON.parse(rawText) as ErrorEnvelopeShape | null;
    const errorObj =
      body && typeof body === 'object' && body.error && typeof body.error === 'object'
        ? body.error
        : null;
    const parsedCode =
      typeof errorObj?.code === 'string' && errorObj.code.trim() ? errorObj.code : null;
    const parsedMessage =
      typeof errorObj?.message === 'string' && errorObj.message.trim() ? errorObj.message : null;
    if (parsedCode || parsedMessage) {
      code = parsedCode ?? 'HTTP_ERROR';
      message = parsedMessage ?? `Request failed with status ${response.status}`;
    }
  } catch {
    // Non-JSON response:
    // - For gateway/proxy errors (502, 503, 504), keep the clear server-unreachable message.
    // - For other statuses, preserve trimmed plain-text error messages while avoiding raw HTML.
    if (!isGatewayUnreachable && !isHtmlBody(rawText, response.headers.get('Content-Type'))) {
      message = rawText.slice(0, MAX_PLAIN_TEXT_ERROR_CHARS);
    }
  }

  return new ApiClientError(response.status, code, message);
}

/**
 * Call a control-plane endpoint. The route, method, parameters, body and result are all typed
 * from the generated OpenAPI schema, so calling an endpoint the server does not serve is a
 * compile error.
 */
export async function apiCall<R extends ApiRoute, M extends MethodOf<R>>(
  method: M,
  route: R,
  options: ApiCallOptions<Operation<R, M>> = {},
): Promise<SuccessBody<Operation<R, M>>> {
  const url = buildApiUrl(route, options.path, options.query);

  const activeToken = options.bearerTokenOverride ?? bearerToken;
  const headers = new Headers({ Accept: 'application/json' });
  if (options.body !== undefined) headers.set('Content-Type', 'application/json');
  if (activeToken) headers.set('Authorization', `Bearer ${activeToken}`);
  if (activeWorkspaceId) headers.set(WORKSPACE_HEADER, activeWorkspaceId);

  const response = await fetchOrNetworkError(url, {
    method: method.toUpperCase(),
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    credentials: 'same-origin',
    signal: options.signal,
  });

  if (!response.ok) {
    if (response.status === 401 && activeToken && !options.skipUnauthorizedHandler) {
      unauthorizedListener?.();
    }
    throw await toClientError(response);
  }

  if (response.status === 204 || response.status === 205) {
    return undefined as unknown as SuccessBody<Operation<R, M>>;
  }

  const contentType = response.headers.get('Content-Type');
  if (contentType && contentType.trim() && !isJsonMediaType(contentType)) {
    throw new ApiClientError(response.status, 'INVALID_RESPONSE', INVALID_RESPONSE_MESSAGE);
  }

  let rawText: string;
  try {
    rawText = await response.text();
  } catch (err) {
    if (isAbortError(err)) {
      throw err;
    }
    throw new ApiClientError(response.status, 'INVALID_RESPONSE', INVALID_RESPONSE_MESSAGE);
  }

  try {
    return JSON.parse(rawText) as SuccessBody<Operation<R, M>>;
  } catch {
    throw new ApiClientError(response.status, 'INVALID_RESPONSE', INVALID_RESPONSE_MESSAGE);
  }
}

export interface ApiDownloadResult {
  blob: Blob;
  filename: string | null;
  contentType: string;
  truncated: boolean;
}

function parseContentDispositionFilename(headerValue: string | null): string | null {
  if (!headerValue) return null;
  const match = /filename="([^"]+)"/i.exec(headerValue);
  return match?.[1] ?? null;
}

/**
 * Download a non-JSON attachment from a control-plane endpoint (such as `GET /api/audit/export`)
 * with typed route/query validation and bearer authentication.
 */
export async function apiDownload<R extends ApiRoute, M extends MethodOf<R>>(
  method: M,
  route: R,
  options: ApiCallOptions<Operation<R, M>> & { accept?: string } = {},
): Promise<ApiDownloadResult> {
  const url = buildApiUrl(route, options.path, options.query);

  const activeToken = options.bearerTokenOverride ?? bearerToken;
  const headers = new Headers();
  if (options.accept) headers.set('Accept', options.accept);
  if (activeToken) headers.set('Authorization', `Bearer ${activeToken}`);
  if (activeWorkspaceId) headers.set(WORKSPACE_HEADER, activeWorkspaceId);

  const response = await fetchOrNetworkError(url, {
    method: method.toUpperCase(),
    headers,
    credentials: 'same-origin',
    signal: options.signal,
  });

  if (!response.ok) {
    if (response.status === 401 && activeToken && !options.skipUnauthorizedHandler) {
      unauthorizedListener?.();
    }
    throw await toClientError(response);
  }

  const blob = await response.blob();
  return {
    blob,
    filename: parseContentDispositionFilename(response.headers.get('Content-Disposition')),
    contentType: response.headers.get('Content-Type') ?? 'application/octet-stream',
    truncated:
      response.headers.get('X-Audit-Export-Truncated')?.toLowerCase() === 'true' ||
      response.headers.get('X-Run-Logs-Truncated')?.toLowerCase() === 'true' ||
      response.headers.get('X-Usage-Export-Truncated')?.toLowerCase() === 'true',
  };
}

export function validatePolicyPredicate(
  body: RequestBodyOf<Operation<'/policies/validate-predicate', 'post'>>,
  signal?: AbortSignal,
): Promise<SuccessBody<Operation<'/policies/validate-predicate', 'post'>>> {
  return apiCall('post', '/policies/validate-predicate', { body, signal });
}

type ClassifiedPredicateValidationError =
  | { readonly kind: 'rate_limited'; readonly serverMessage: string | null }
  | { readonly kind: 'client_error'; readonly serverMessage: string | null }
  | { readonly kind: 'unreachable'; readonly serverMessage: null };

export function classifyPredicateValidationError(
  error: unknown,
): ClassifiedPredicateValidationError {
  if (error instanceof ApiClientError) {
    const trimmedMessage = error.message.trim();
    const serverMessage = trimmedMessage.length > 0 ? trimmedMessage : null;
    if (error.status === 429) {
      return { kind: 'rate_limited', serverMessage };
    }
    if (error.status >= 400 && error.status < 500) {
      return { kind: 'client_error', serverMessage };
    }
  }
  return { kind: 'unreachable', serverMessage: null };
}

export function formatPredicateValidationError(
  error: unknown,
  options: {
    readonly context: 'panel' | 'save';
    readonly tableName: string;
    readonly surfaceLabel?: string;
  },
): string {
  const classified = classifyPredicateValidationError(error);
  const { context, tableName, surfaceLabel = 'table filter' } = options;

  switch (classified.kind) {
    case 'rate_limited':
      return context === 'save'
        ? `Predicate validation for ${tableName} is temporarily busy. Retry shortly before saving.`
        : 'Predicate validation is temporarily busy. Retry shortly or try Validate again.';
    case 'client_error':
      return classified.serverMessage
        ? `Could not validate RLIKE ${surfaceLabel} for ${tableName}: ${classified.serverMessage}`
        : `Could not validate RLIKE ${surfaceLabel} for ${tableName}.`;
    case 'unreachable':
      return context === 'save'
        ? `Could not verify RLIKE ${surfaceLabel} for ${tableName} because the validation endpoint is unreachable. Try again before saving.`
        : 'Could not verify RLIKE pattern with the server right now. Check your connection or try Validate again.';
    default: {
      const _exhaustive: never = classified;
      return _exhaustive;
    }
  }
}

export function errorMessage(error: unknown, fallback = 'Request failed.'): string {
  if (isFetchNetworkError(error)) {
    return SERVER_UNREACHABLE_MESSAGE;
  }
  return error instanceof Error && error.message ? error.message : fallback;
}
