/**
 * The stable error vocabulary of the Activepieces integration boundary.
 *
 * Two rules shape this file:
 *
 * 1. A caller learns what *it* can do about a failure, not what the vendor said. Vendor status
 *    codes and bodies stay in structured logs; clients see one of these codes.
 * 2. A licence denial is never reported as an outage. An operator who reads
 *    `ACTIVEPIECES_FEATURE_NOT_LICENSED` goes looking for a contract; one who reads
 *    `ACTIVEPIECES_UNAVAILABLE` goes looking for a server. Confusing them wastes both.
 */

export const ACTIVEPIECES_ERROR_CODES = [
  'ACTIVEPIECES_UNAVAILABLE',
  'ACTIVEPIECES_TIMEOUT',
  'ACTIVEPIECES_AUTH_FAILED',
  'ACTIVEPIECES_FEATURE_NOT_LICENSED',
  'ACTIVEPIECES_CAPABILITY_UNAVAILABLE',
  'ACTIVEPIECES_VERSION_INCOMPATIBLE',
  'ACTIVEPIECES_PROJECT_NOT_PROVISIONED',
  'ACTIVEPIECES_BINDING_MISMATCH',
  'ACTIVEPIECES_RESOURCE_NOT_FOUND',
  'ACTIVEPIECES_RATE_LIMITED',
  'ACTIVEPIECES_REQUEST_REJECTED',
  'WORKSPACE_ACCESS_DENIED',
  'WORKFLOW_ACTIVATION_BLOCKED',
  'PHASE3_INGRESS_NOT_READY',
] as const;

export type ActivepiecesErrorCode = (typeof ACTIVEPIECES_ERROR_CODES)[number];

/**
 * A refusal or failure at the integration boundary.
 *
 * `vendorStatus` and `vendorMessage` are for logs only: `toPublic()` deliberately omits them so a
 * controller cannot leak a vendor stack trace by serialising the error (§13 of the brief).
 */
export class ActivepiecesError extends Error {
  readonly code: ActivepiecesErrorCode;
  readonly vendorStatus: number | null;
  readonly correlationId: string | null;
  readonly detail: string | null;
  /** Vendor-suggested wait, in milliseconds, when it said one. Used by the retry policy. */
  readonly retryAfterMs: number | null;

  constructor(
    code: ActivepiecesErrorCode,
    message: string,
    options: {
      vendorStatus?: number | null;
      correlationId?: string | null;
      detail?: string | null;
      retryAfterMs?: number | null;
    } = {},
  ) {
    super(message);
    this.name = 'ActivepiecesError';
    this.code = code;
    this.vendorStatus = options.vendorStatus ?? null;
    this.correlationId = options.correlationId ?? null;
    this.detail = options.detail ?? null;
    this.retryAfterMs = options.retryAfterMs ?? null;
  }

  /** The only shape that may cross the HTTP boundary. */
  toPublic(): { code: ActivepiecesErrorCode; message: string; correlationId: string | null } {
    return { code: this.code, message: this.message, correlationId: this.correlationId };
  }
}

/**
 * Maps a vendor HTTP status onto our vocabulary.
 *
 * `402` is the case the brief singles out: Activepieces answers `402 FEATURE_DISABLED` when the
 * edition or plan does not include a feature. It must never surface as success, and it must not be
 * confused with `403` (authenticated but not permitted) or `5xx` (vendor broken).
 */
export function errorCodeForStatus(status: number): ActivepiecesErrorCode {
  if (status === 401) return 'ACTIVEPIECES_AUTH_FAILED';
  if (status === 402) return 'ACTIVEPIECES_FEATURE_NOT_LICENSED';
  if (status === 404) return 'ACTIVEPIECES_RESOURCE_NOT_FOUND';
  if (status === 408) return 'ACTIVEPIECES_TIMEOUT';
  if (status === 429) return 'ACTIVEPIECES_RATE_LIMITED';
  if (status === 403) return 'ACTIVEPIECES_CAPABILITY_UNAVAILABLE';
  if (status >= 500) return 'ACTIVEPIECES_UNAVAILABLE';
  return 'ACTIVEPIECES_REQUEST_REJECTED';
}

/** True when the failure is worth retrying. Provisioning, creation and activation are not. */
export function isRetryable(code: ActivepiecesErrorCode): boolean {
  return (
    code === 'ACTIVEPIECES_TIMEOUT' ||
    code === 'ACTIVEPIECES_RATE_LIMITED' ||
    code === 'ACTIVEPIECES_UNAVAILABLE'
  );
}
