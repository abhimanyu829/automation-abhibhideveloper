/**
 * Maps an API failure onto the single UI state a page is allowed to render.
 *
 * Two rules hold here and nowhere else, so they cannot drift per page:
 *
 *  1. **Copy is local.** A server message is never rendered for the security states.
 *     The API's envelope may legitimately contain a tenant or workspace name, and a
 *     denial view must not confirm that a resource exists. Field-level validation
 *     detail is the one exception: those messages are documented as safe, contain no
 *     resource identity, and are the only way to say *which* input was rejected.
 *  2. **No fabrication.** A rate-limited answer produces no countdown, an unavailable
 *     mail driver produces "no message was sent", and an unknown status produces
 *     "unexpected response" rather than a guess.
 */

import type { ApiClientError } from './api-client';

/** Every distinct state the UI knows how to render. */
export type FailureKind =
  | 'unauthenticated'
  | 'session_expired'
  | 'account_suspended'
  | 'email_unverified'
  | 'not_a_member'
  | 'insufficient_permission'
  | 'security_check_failed'
  | 'mfa_required'
  | 'mfa_invalid'
  | 'invalid_credentials'
  | 'rate_limited'
  | 'mail_unavailable'
  | 'invitation_invalid'
  | 'not_found'
  | 'validation_failed'
  | 'conflict'
  | 'server_unavailable'
  | 'unexpected_response';

export interface UiFailure {
  readonly kind: FailureKind;
  /** Safe, local, user-facing sentence. Never server HTML, never a stack trace. */
  readonly message: string;
  /** Correlation id for support, when the response carried one. */
  readonly requestId: string | null;
  /** Field name to message, from a `VALIDATION_ERROR` envelope only. */
  readonly fieldErrors: Readonly<Record<string, string>>;
}

/** Failure kinds whose only correct action is to send the user to `/login`. */
const REDIRECT_KINDS: ReadonlySet<FailureKind> = new Set<FailureKind>([
  'unauthenticated',
  'session_expired',
]);

/** True when a page must redirect to `/login` instead of rendering a message. */
export function requiresLoginRedirect(kind: FailureKind): boolean {
  return REDIRECT_KINDS.has(kind);
}

/** Where a redirect goes, so the login page can explain why it is showing. */
export function loginPathFor(kind: FailureKind): string {
  return kind === 'session_expired' ? '/login?reason=session-expired' : '/login';
}

const MESSAGES: Readonly<Record<FailureKind, string>> = {
  unauthenticated: 'Sign in to continue.',
  session_expired: 'Your session has ended. Sign in again to continue.',
  account_suspended: 'This account is suspended. Contact your platform administrator.',
  email_unverified: 'Confirm your email address before continuing.',
  not_a_member: 'You do not have access to this organization.',
  insufficient_permission: 'Your role does not grant permission for this action.',
  security_check_failed:
    'The security check for this request failed. Reload the page and try again.',
  mfa_required: 'Enter a code from your authenticator app to continue.',
  mfa_invalid: 'That code is not valid. Try the next code from your authenticator app.',
  invalid_credentials: 'The email address or password is incorrect.',
  rate_limited: 'Too many attempts. Try again shortly.',
  mail_unavailable:
    'Email delivery is not configured on this deployment, so no message was sent. A platform administrator must configure a mail driver.',
  invitation_invalid: 'This link is expired, revoked, or already used.',
  not_found: 'That resource does not exist, or it is not visible to you.',
  validation_failed: 'Check the highlighted fields and try again.',
  conflict: 'That change conflicts with the current state. Reload and try again.',
  server_unavailable: 'The platform is temporarily unavailable. Try again in a moment.',
  unexpected_response: 'The platform returned a response this application could not read.',
};

/** Reads `details` into a field map, keeping the first message per path. */
function readFieldErrors(error: ApiClientError): Readonly<Record<string, string>> {
  const details = error.details;
  if (details === undefined || details.length === 0) {
    return {};
  }
  const fieldErrors: Record<string, string> = {};
  for (const detail of details) {
    if (fieldErrors[detail.path] === undefined) {
      fieldErrors[detail.path] = detail.message;
    }
  }
  return fieldErrors;
}

/** True when the 403 came from the CSRF/origin guard rather than a role check. */
function isSecurityCheckFailure(error: ApiClientError): boolean {
  const details = error.details;
  if (details === undefined) {
    return false;
  }
  return details.some((detail) => detail.path === 'origin' || detail.path === 'csrf');
}

function kindFor(error: ApiClientError): FailureKind {
  switch (error.code) {
    case 'UNAUTHENTICATED':
      return 'unauthenticated';
    case 'SESSION_EXPIRED':
      return 'session_expired';
    case 'ACCOUNT_SUSPENDED':
      return 'account_suspended';
    case 'EMAIL_UNVERIFIED':
      return 'email_unverified';
    case 'MEMBERSHIP_REQUIRED':
      return 'not_a_member';
    case 'FORBIDDEN':
      return isSecurityCheckFailure(error) ? 'security_check_failed' : 'insufficient_permission';
    case 'MFA_REQUIRED':
      return 'mfa_required';
    case 'MFA_INVALID':
      return 'mfa_invalid';
    case 'INVALID_CREDENTIALS':
      return 'invalid_credentials';
    case 'RATE_LIMITED':
      return 'rate_limited';
    case 'MAIL_UNAVAILABLE':
      return 'mail_unavailable';
    case 'INVITATION_INVALID':
      return 'invitation_invalid';
    case 'NOT_FOUND':
      return 'not_found';
    case 'VALIDATION_ERROR':
      return 'validation_failed';
    case 'CONFLICT':
      return 'conflict';
    case 'SERVICE_UNAVAILABLE':
    case 'DEPENDENCY_UNAVAILABLE':
    case 'INTERNAL_ERROR':
    case 'NETWORK_ERROR':
    case 'TIMEOUT':
      return 'server_unavailable';
    default:
      return 'unexpected_response';
  }
}

/** Corrects a code that contradicts its own status line. */
function refineKind(error: ApiClientError, kind: FailureKind): FailureKind {
  if (kind === 'unexpected_response' && error.status === 404) {
    return 'not_found';
  }
  // Documented behaviour: any 401 means "sign in again", whatever the code says.
  if (error.status === 401) {
    return error.code === 'SESSION_EXPIRED' ? 'session_expired' : 'unauthenticated';
  }
  if (error.status === 429) {
    return 'rate_limited';
  }
  if (error.status === 503 && error.code === 'MAIL_UNAVAILABLE') {
    return 'mail_unavailable';
  }
  return kind;
}

/**
 * Reduces an `ApiClientError` to the renderable state.
 *
 * @param error The transport failure. Never rendered directly.
 */
export function toUiFailure(error: ApiClientError): UiFailure {
  const kind = refineKind(error, kindFor(error));
  // A validation failure without detail is not useful copy, but it is not a lie
  // either: the generic sentence tells the user to look at the form.
  return {
    kind,
    message: MESSAGES[kind],
    requestId: error.requestId,
    fieldErrors: kind === 'validation_failed' ? readFieldErrors(error) : {},
  };
}

/** Builds a failure from a kind, for states a page derives without an API error. */
export function uiFailure(kind: FailureKind): UiFailure {
  return { kind, message: MESSAGES[kind], requestId: null, fieldErrors: {} };
}

/** The sentence for a kind, without constructing a failure. */
export function failureMessage(kind: FailureKind): string {
  return MESSAGES[kind];
}

/**
 * The server's message for one field, when it sent one.
 *
 * Only `VALIDATION_ERROR` detail reaches here, so a denial can never be dressed up as a
 * field error about a resource the caller may not see.
 */
export function fieldErrorOf(failure: UiFailure | null, field: string): string | null {
  if (failure === null) {
    return null;
  }
  return failure.fieldErrors[field] ?? null;
}
