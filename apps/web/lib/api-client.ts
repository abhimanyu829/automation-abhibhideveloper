/**
 * Typed, runtime-validated Browser API client.
 *
 * Design rules:
 *  - every response is validated against the shared contract schema, so a
 *    backend change that drifts from the contract produces a clean
 *    `INVALID_RESPONSE` error instead of an undefined field crashing the UI,
 *  - failures are returned as values (never thrown), so every caller must
 *    decide how to render the failure,
 *  - request timeouts are enforced with AbortController; a hung backend cannot
 *    leave the UI spinning forever,
 *  - error messages surfaced to users come from the server's documented
 *    envelope or from a local, generic string. Never from a stack trace.
 *
 * `requestJson` / `requestEmpty` are the shared transport used by both this
 * health client and the session/tenancy client in `session-client.ts`, so the
 * timeout, error-envelope and cookie behaviour exist in exactly one place.
 */

import {
  API_V1_PREFIX,
  REQUEST_ID_HEADER,
  apiErrorEnvelopeSchema,
  livenessResponseSchema,
  readinessResponseSchema,
  type ApiErrorCode,
  type ApiErrorDetail,
  type LivenessResponse,
  type ReadinessResponse,
} from '@saas/contracts';

export type ClientErrorCode = ApiErrorCode | 'NETWORK_ERROR' | 'TIMEOUT' | 'INVALID_RESPONSE';

export interface ApiClientError {
  readonly code: ClientErrorCode;
  readonly message: string;
  /** HTTP status when a response was received, otherwise null. */
  readonly status: number | null;
  /** Server correlation id, when the response carried one. */
  readonly requestId: string | null;
  /**
   * Field-level explanations from the server envelope, when it supplied any.
   *
   * Optional rather than always present so that a locally-produced failure
   * (`NETWORK_ERROR`, `TIMEOUT`) does not have to invent an empty list.
   */
  readonly details?: readonly ApiErrorDetail[];
}

export type ApiResult<T> =
  { readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: ApiClientError };

/** Structural schema contract; satisfied by any Zod schema from `@saas/contracts`. */
interface ResponseSchema<T> {
  parse(input: unknown): T;
}

export interface ApiClient {
  getLiveness(): Promise<ApiResult<LivenessResponse>>;
  getReadiness(): Promise<ApiResult<ReadinessResponse>>;
}

export interface CreateApiClientOptions {
  /** Absolute base URL of the API, without a trailing slash. */
  readonly baseUrl: string;
  /** Per-request timeout in milliseconds. */
  readonly timeoutMs?: number;
  /** Injectable fetch, used by tests. Defaults to the global fetch. */
  readonly fetchImpl?: typeof fetch;
}

export const DEFAULT_TIMEOUT_MS = 8000;

/** HTTP methods this client issues. `HEAD`/`OPTIONS` are not needed by the UI. */
export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

/** Fields common to every request this client can make. */
export interface ApiRequestOptions {
  /**
   * Base URL without a trailing slash. An empty string means "this origin",
   * which is how the browser client reaches the API through the Next rewrite
   * configured in `next.config.ts` (first-party cookies, no CORS).
   */
  readonly baseUrl: string;
  /** Path *after* `/api/v1`, e.g. `/auth/me`. */
  readonly path: string;
  readonly method?: HttpMethod;
  /** JSON body. Omitted entirely (no `content-type`) when `undefined`. */
  readonly body?: unknown;
  /**
   * A non-JSON body, sent verbatim with the given content type.
   *
   * Only the template package upload uses this: the artefact is a ZIP, and base64 or multipart
   * wrapping would add a layer the API does not accept. Mutually exclusive with `body`; when both are
   * supplied the bytes win, because a caller that prepared bytes meant them.
   */
  readonly bodyBytes?: { readonly bytes: Uint8Array; readonly contentType: string };
  /** Extra request headers, e.g. the CSRF double-submit token. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Per-request timeout in milliseconds. */
  readonly timeoutMs?: number;
  /** Injectable fetch, used by tests. Defaults to the global fetch. */
  readonly fetchImpl?: typeof fetch;
  /**
   * Supplies the `Cookie` header.
   *
   * Only server-side callers use this: a React Server Component that needs the
   * caller's session forwards the incoming `Cookie` header verbatim. The browser
   * client never reads or stores the session secret, so it omits this.
   */
  readonly cookieSource?: () => string | null;
}

export interface JsonRequestOptions<T> extends ApiRequestOptions {
  readonly schema: ResponseSchema<T>;
}

export type EmptyRequestOptions = ApiRequestOptions;

function joinUrl(baseUrl: string, path: string): string {
  const trimmed = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  return `${trimmed}${API_V1_PREFIX}${path}`;
}

/** What the transport hands back on a 2xx: the raw text, plus correlation metadata. */
interface RawResponse {
  readonly status: number;
  readonly requestId: string | null;
  readonly body: string;
}

/**
 * Performs one request and normalises every failure into an `ApiClientError`.
 *
 * Deliberately knows nothing about response bodies: a caller decides whether an
 * empty body is acceptable (`requestEmpty`) or a contract violation (`requestJson`).
 */
async function execute(options: ApiRequestOptions): Promise<ApiResult<RawResponse>> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      error: {
        code: 'NETWORK_ERROR',
        message: 'The browser does not support network requests.',
        status: null,
        requestId: null,
      },
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(
    () => {
      controller.abort();
    },
    Math.max(250, options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  );

  const headers: Record<string, string> = {
    accept: 'application/json',
    ...options.headers,
  };

  let payload: string | ArrayBuffer | undefined;
  if (options.bodyBytes !== undefined) {
    headers['content-type'] = options.bodyBytes.contentType;
    // A fresh ArrayBuffer copy: Fetch's BodyInit accepts one, and a view into a larger buffer would
    // otherwise send the whole thing.
    payload = options.bodyBytes.bytes.buffer.slice(
      options.bodyBytes.bytes.byteOffset,
      options.bodyBytes.bytes.byteOffset + options.bodyBytes.bytes.byteLength,
    ) as ArrayBuffer;
  } else if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(options.body);
  }

  const forwardedCookie = options.cookieSource?.() ?? null;
  if (forwardedCookie !== null && forwardedCookie.trim() !== '') {
    headers['cookie'] = forwardedCookie;
  }

  let response: Response;
  try {
    response = await fetchImpl(joinUrl(options.baseUrl, options.path), {
      method: options.method ?? 'GET',
      headers,
      signal: controller.signal,
      ...(payload === undefined ? {} : { body: payload }),
      // Session state and health data must never be served from a stale cache.
      cache: 'no-store',
      // Cookies are first-party through the same-origin rewrite, and `include`
      // keeps the client correct if a deployment points at the API origin
      // directly with CORS configured.
      credentials: 'include',
    });
  } catch {
    const aborted = controller.signal.aborted;
    return {
      ok: false,
      error: {
        code: aborted ? 'TIMEOUT' : 'NETWORK_ERROR',
        message: aborted
          ? 'The platform did not respond in time.'
          : 'The platform could not be reached from this browser.',
        status: null,
        requestId: null,
      },
    };
  } finally {
    clearTimeout(timer);
  }

  const requestId = response.headers.get(REQUEST_ID_HEADER);
  const rawBody = await safeReadText(response);

  if (!response.ok) {
    const parsedError = parseErrorEnvelope(rawBody);
    return {
      ok: false,
      error: {
        code: parsedError?.code ?? 'NETWORK_ERROR',
        message: parsedError?.message ?? 'The platform rejected the request.',
        status: response.status,
        requestId: parsedError?.requestId ?? requestId,
        ...(parsedError?.details === undefined ? {} : { details: parsedError.details }),
      },
    };
  }

  return { ok: true, data: { status: response.status, requestId, body: rawBody } };
}

/** Performs a request whose response body must satisfy the given schema. */
export async function requestJson<T>(options: JsonRequestOptions<T>): Promise<ApiResult<T>> {
  const result = await execute(options);
  if (!result.ok) {
    return result;
  }

  const parsedJson = safeParseJson(result.data.body);
  if (parsedJson === undefined) {
    return {
      ok: false,
      error: {
        code: 'INVALID_RESPONSE',
        message: 'The platform returned a response this application could not read.',
        status: result.data.status,
        requestId: result.data.requestId,
      },
    };
  }

  try {
    return { ok: true, data: options.schema.parse(parsedJson) };
  } catch {
    return {
      ok: false,
      error: {
        code: 'INVALID_RESPONSE',
        message: 'The platform returned a response that did not match the expected contract.',
        status: result.data.status,
        requestId: result.data.requestId,
      },
    };
  }
}

/**
 * Performs a request that documents no response body (`204`, or a bare `200`).
 *
 * Any non-empty body is ignored rather than parsed: these endpoints answer with
 * a status code alone, and inventing a payload expectation would turn a
 * compliant response into `INVALID_RESPONSE`.
 */
export async function requestEmpty(options: EmptyRequestOptions): Promise<ApiResult<null>> {
  const result = await execute(options);
  return result.ok ? { ok: true, data: null } : result;
}

export function createApiClient(options: CreateApiClientOptions): ApiClient {
  return {
    getLiveness: () =>
      requestJson({
        baseUrl: options.baseUrl,
        path: '/health/live',
        timeoutMs: options.timeoutMs,
        fetchImpl: options.fetchImpl,
        schema: livenessResponseSchema,
      }),
    getReadiness: () =>
      requestJson({
        baseUrl: options.baseUrl,
        path: '/health/ready',
        timeoutMs: options.timeoutMs,
        fetchImpl: options.fetchImpl,
        schema: readinessResponseSchema,
      }),
  };
}

async function safeReadText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

function safeParseJson(raw: string): unknown {
  if (raw.trim() === '') {
    return undefined;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function parseErrorEnvelope(raw: string): {
  code: ApiErrorCode;
  message: string;
  requestId: string | null;
  details: readonly ApiErrorDetail[] | undefined;
} | null {
  const parsed = safeParseJson(raw);
  if (parsed === undefined) {
    return null;
  }
  const result = apiErrorEnvelopeSchema.safeParse(parsed);
  if (!result.success) {
    return null;
  }
  return {
    code: result.data.error.code,
    message: result.data.error.message,
    requestId: result.data.error.requestId,
    details: result.data.error.details,
  };
}
