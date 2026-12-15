import type { ProbeResult } from './probe';

/**
 * Turns an arbitrary driver error into a short, client-safe reason string.
 *
 * Deliberately never returns the original error message: PostgreSQL, Redis, and
 * S3 client errors routinely embed hostnames, ports, bucket names, and account
 * identifiers. Those belong in the (redacted) server log, never in an HTTP
 * response or a readiness payload.
 */
const KNOWN_ERROR_REASONS: Readonly<Record<string, string>> = {
  // PostgreSQL SQLSTATE / libpq codes
  '28P01': 'authentication failed',
  '28000': 'authentication failed',
  '3D000': 'database does not exist',
  '42501': 'insufficient database privileges',
  '53300': 'too many database connections',
  '57P01': 'database is shutting down',
  '57P03': 'database is starting up',
  '08006': 'connection failure',
  '08001': 'connection failure',

  // Node network errors
  ECONNREFUSED: 'connection refused',
  ECONNRESET: 'connection reset',
  ETIMEDOUT: 'timed out',
  ESOCKETTIMEDOUT: 'timed out',
  EHOSTUNREACH: 'host unreachable',
  ENETUNREACH: 'network unreachable',
  ENOTFOUND: 'host not found',
  EAI_AGAIN: 'host lookup failed',
  EPIPE: 'connection closed',

  // S3 / object storage
  NoSuchBucket: 'bucket not found',
  NotFound: 'object storage resource not found',
  InvalidAccessKeyId: 'authentication failed',
  SignatureDoesNotMatch: 'authentication failed',
  AccessDenied: 'access denied',
  InvalidBucketName: 'invalid bucket name',

  // Redis
  NOAUTH: 'authentication required',
  WRONGPASS: 'authentication failed',
  ERR_PROTOCOL_ERROR: 'protocol error',
  ECONNREFUSED_REDIS: 'connection refused',
};

/** Error names that mean "the probe deadline elapsed". */
const TIMEOUT_NAMES = new Set([
  'TimeoutError',
  'AbortError',
  'RequestTimeout',
  'RequestTimeoutException',
]);

interface ErrorLike {
  readonly name?: unknown;
  readonly code?: unknown;
  readonly message?: unknown;
  readonly status?: unknown;
  readonly $metadata?: { readonly httpStatusCode?: unknown };
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function sanitizeDependencyError(error: unknown): string {
  if (error === null || error === undefined) {
    return 'dependency unavailable';
  }

  if (typeof error === 'object') {
    const candidate = error as ErrorLike;
    const name = readString(candidate.name);
    const code = readString(candidate.code);

    if (name !== undefined && TIMEOUT_NAMES.has(name)) {
      return 'timed out';
    }
    if (code !== undefined) {
      const mapped = KNOWN_ERROR_REASONS[code];
      if (mapped !== undefined) {
        return mapped;
      }
    }
    if (name !== undefined) {
      const mappedByName = KNOWN_ERROR_REASONS[name];
      if (mappedByName !== undefined) {
        return mappedByName;
      }
    }
    if (name === 'Error' || name === 'AggregateError') {
      const message = readString(candidate.message) ?? '';
      if (
        message.toLowerCase().includes('timeout') ||
        message.toLowerCase().includes('timed out')
      ) {
        return 'timed out';
      }
    }
    if (name === 'ZodError') {
      return 'invalid configuration';
    }
  }

  if (typeof error === 'string' && error.toLowerCase().includes('timeout')) {
    return 'timed out';
  }

  return 'dependency unavailable';
}

/** Builds a failed probe result from any thrown value. */
export function failedProbe(error: unknown, latencyMs: number | null): ProbeResult {
  return { ok: false, latencyMs, message: sanitizeDependencyError(error) };
}
