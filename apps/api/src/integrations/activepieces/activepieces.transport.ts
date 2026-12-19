import { ActivepiecesError, errorCodeForStatus } from './activepieces.errors';

/**
 * The only place in the SaaS that performs an HTTP request against Activepieces.
 *
 * The brief's rule (§10.1, §30 of the strict rules) is that no other module may talk to the vendor.
 * This class is what makes that rule enforceable, because it accepts **no arbitrary path**: the
 * caller asks for a named operation from a closed list. There is no method that forwards a URL, a
 * path, a query string or a method chosen by a caller, so a "proxy anything" endpoint cannot be
 * built on top of it by accident.
 *
 * It also refuses to follow redirects. A vendor that answers `302` to another host is either
 * misconfigured or hostile, and following it would defeat the host allowlist.
 */

/** Minimal response surface, so tests can substitute one without a network. */
export interface HttpResponseLike {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export interface HttpRequestInit {
  readonly method: 'GET' | 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  readonly redirect: 'manual';
}

export type FetchLike = (url: string, init: HttpRequestInit) => Promise<HttpResponseLike>;

/**
 * Named operations. Each maps to exactly one vendor path, and the paths are the ones verified in
 * `docs/phase-5/pre-implementation-audit.md` §9.1 — nothing else is reachable.
 */
export const ACTIVEPIECES_OPERATIONS = {
  health: '/api/v1/health',
  flags: '/api/v1/flags',
} as const;

export type ActivepiecesOperation = keyof typeof ACTIVEPIECES_OPERATIONS;

export interface TransportDependencies {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly fetchImpl?: FetchLike;
}

export interface TransportResult {
  readonly status: number;
  readonly body: string;
}

/** Header names whose values must never be logged or echoed. */
const SENSITIVE_HEADERS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'proxy-authorization',
]);

export class ActivepiecesTransport {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly fetchImpl: FetchLike;

  constructor(dependencies: TransportDependencies) {
    this.baseUrl = dependencies.baseUrl.replace(/\/+$/u, '');
    this.timeoutMs = dependencies.timeoutMs;
    this.maxResponseBytes = dependencies.maxResponseBytes;
    // `globalThis.fetch` is typed loosely enough that assigning it here needs no cast.
    this.fetchImpl = dependencies.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  }

  /**
   * Performs one named read.
   *
   * Every failure becomes an {@link ActivepiecesError}: a caller never sees a `TypeError` from
   * `fetch`, an `AbortError` from the timeout, or a parse error from malformed JSON.
   */
  async read(
    operation: ActivepiecesOperation,
    correlationId: string | null = null,
  ): Promise<TransportResult> {
    const path = ACTIVEPIECES_OPERATIONS[operation];
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);

    let response: HttpResponseLike;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: controller.signal,
        // Refusing to follow redirects keeps the allowlisted host authoritative.
        redirect: 'manual',
      });
    } catch (error) {
      const aborted = controller.signal.aborted;
      throw new ActivepiecesError(
        aborted ? 'ACTIVEPIECES_TIMEOUT' : 'ACTIVEPIECES_UNAVAILABLE',
        aborted
          ? 'Activepieces did not answer within the configured timeout.'
          : 'Activepieces could not be reached.',
        { correlationId, detail: error instanceof Error ? error.name : null },
      );
    } finally {
      clearTimeout(timer);
    }

    // A redirect is a host change. Treat it as a refusal, whatever the target says.
    if (response.status >= 300 && response.status < 400) {
      throw new ActivepiecesError(
        'ACTIVEPIECES_REQUEST_REJECTED',
        'Activepieces answered with a redirect, which is not followed.',
        {
          vendorStatus: response.status,
          correlationId,
        },
      );
    }

    const body = await this.readBounded(response, correlationId);

    if (response.status >= 400) {
      throw new ActivepiecesError(
        errorCodeForStatus(response.status),
        messageForStatus(response.status),
        {
          vendorStatus: response.status,
          correlationId,
          detail: body.slice(0, 200),
          retryAfterMs: parseRetryAfterMs(response.headers.get('retry-after')),
        },
      );
    }

    return { status: response.status, body };
  }

  /**
   * Reads the body with a hard cap.
   *
   * The cap is applied to the text that actually arrived rather than only to a `content-length`
   * header, because a chunked or lying response would otherwise be unbounded (§P5-027).
   */
  private async readBounded(
    response: HttpResponseLike,
    correlationId: string | null,
  ): Promise<string> {
    const declared = response.headers.get('content-length');
    if (declared !== null) {
      const size = Number(declared);
      if (Number.isFinite(size) && size > this.maxResponseBytes) {
        throw new ActivepiecesError(
          'ACTIVEPIECES_REQUEST_REJECTED',
          'Activepieces response exceeded the configured size limit.',
          {
            vendorStatus: response.status,
            correlationId,
          },
        );
      }
    }

    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new ActivepiecesError(
        'ACTIVEPIECES_UNAVAILABLE',
        'Activepieces response could not be read.',
        {
          vendorStatus: response.status,
          correlationId,
        },
      );
    }

    if (text.length > this.maxResponseBytes) {
      throw new ActivepiecesError(
        'ACTIVEPIECES_REQUEST_REJECTED',
        'Activepieces response exceeded the configured size limit.',
        {
          vendorStatus: response.status,
          correlationId,
        },
      );
    }
    return text;
  }
}

/**
 * Reads a `Retry-After` header in either of the two forms the specification allows.
 *
 * Returns `null` for anything unparsable rather than guessing: a bogus wait is worse than none,
 * because it would push the retry past its deadline.
 */
export function parseRetryAfterMs(header: string | null, now: Date = new Date()): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (trimmed === '') return null;
  if (/^\d+$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isSafeInteger(seconds) ? seconds * 1_000 : null;
  }
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  const delta = at - now.getTime();
  return delta > 0 ? delta : 0;
}

function messageForStatus(status: number): string {
  if (status === 401) return 'Activepieces rejected the integration credentials.';
  if (status === 402) return 'Activepieces does not include this feature in the licensed edition.';
  if (status === 403) return 'Activepieces refused the request for this account.';
  if (status === 404) return 'Activepieces does not expose this resource.';
  if (status === 429) return 'Activepieces rate-limited the integration.';
  if (status >= 500) return 'Activepieces is unavailable.';
  return 'Activepieces rejected the request.';
}

/**
 * JSON parse that never throws vendor text at a caller. Malformed JSON becomes a stable error, and
 * the raw body is not attached to it.
 */
export function parseJsonBody(body: string, correlationId: string | null = null): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new ActivepiecesError(
      'ACTIVEPIECES_UNAVAILABLE',
      'Activepieces returned a response that is not JSON.',
      {
        correlationId,
      },
    );
  }
}

/**
 * Returns a log-safe view of headers.
 *
 * Present so callers have an approved way to log request metadata. Values of sensitive headers are
 * replaced, never truncated, so no prefix of a secret can reach a log (§P5-028, §P5-178).
 */
export function redactHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const redacted: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    redacted[name] = SENSITIVE_HEADERS.has(name.toLowerCase()) ? '[redacted]' : value;
  }
  return redacted;
}
