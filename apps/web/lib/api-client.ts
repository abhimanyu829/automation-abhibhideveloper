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
 */

import {
  API_V1_PREFIX,
  REQUEST_ID_HEADER,
  apiErrorEnvelopeSchema,
  livenessResponseSchema,
  readinessResponseSchema,
  type ApiErrorCode,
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

const DEFAULT_TIMEOUT_MS = 8000;

function joinUrl(baseUrl: string, path: string): string {
  const trimmed = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  return `${trimmed}${API_V1_PREFIX}${path}`;
}

export function createApiClient(options: CreateApiClientOptions): ApiClient {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  async function request<T>(path: string, schema: ResponseSchema<T>): Promise<ApiResult<T>> {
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
      Math.max(250, timeoutMs),
    );

    let response: Response;
    try {
      response = await fetchImpl(joinUrl(options.baseUrl, path), {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: controller.signal,
        // Health data must never be served from a stale cache.
        cache: 'no-store',
      });
    } catch (error) {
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
        },
      };
    }

    const parsedJson = safeParseJson(rawBody);
    if (parsedJson === undefined) {
      return {
        ok: false,
        error: {
          code: 'INVALID_RESPONSE',
          message: 'The platform returned a response this application could not read.',
          status: response.status,
          requestId,
        },
      };
    }

    try {
      return { ok: true, data: schema.parse(parsedJson) };
    } catch {
      return {
        ok: false,
        error: {
          code: 'INVALID_RESPONSE',
          message: 'The platform returned a response that did not match the expected contract.',
          status: response.status,
          requestId,
        },
      };
    }
  }

  return {
    getLiveness: () => request('/health/live', livenessResponseSchema),
    getReadiness: () => request('/health/ready', readinessResponseSchema),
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

function parseErrorEnvelope(
  raw: string,
): { code: ApiErrorCode; message: string; requestId: string | null } | null {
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
  };
}
