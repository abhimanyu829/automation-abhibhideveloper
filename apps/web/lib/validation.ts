/**
 * Form validation.
 *
 * The email and password rules are the *shared contract* schemas, not a second copy, so
 * the browser refuses exactly what the API would refuse. Field messages are the
 * schema's own, which keeps the wording in one place.
 *
 * Each validator returns `null` when the value is acceptable, otherwise the sentence to
 * show beneath the field.
 */

import {
  TENANT_NAME_MAX_LENGTH,
  displayNameSchema,
  emailSchema,
  passwordSchema,
  slugSchema,
} from '@saas/contracts';

function firstIssueMessage(result: {
  readonly success: boolean;
  readonly error?: { readonly issues: readonly { readonly message: string }[] };
}): string | null {
  if (result.success) {
    return null;
  }
  return result.error?.issues[0]?.message ?? 'This value is not valid';
}

export function validateEmail(value: string): string | null {
  return firstIssueMessage(emailSchema.safeParse(value));
}

export function validatePassword(value: string): string | null {
  return firstIssueMessage(passwordSchema.safeParse(value));
}

export function validateDisplayName(value: string): string | null {
  return firstIssueMessage(displayNameSchema.safeParse(value));
}

/** Requires a non-empty trimmed value. */
export function validateRequired(value: string, message: string): string | null {
  return value.trim() === '' ? message : null;
}

/**
 * Tenant and workspace handles.
 *
 * Delegates to the shared `slugSchema`, which carries the database constraint
 * (`SLUG_PATTERN`, from `0002_identity_and_tenancy.sql`) and its own message, so a handle the
 * form accepts is a handle the API can store.
 */
export function validateSlug(value: string): string | null {
  if (value.trim() === '') {
    return 'Enter a handle';
  }
  return firstIssueMessage(slugSchema.safeParse(value));
}

/** A name for a tenant or workspace, bounded by the shared `TENANT_NAME_MAX_LENGTH`. */
export function validateName(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === '') {
    return 'Enter a name';
  }
  return trimmed.length > TENANT_NAME_MAX_LENGTH
    ? `Use ${String(TENANT_NAME_MAX_LENGTH)} characters or fewer`
    : null;
}

/** A six-digit authenticator code, as the API's confirm schema requires. */
export function validateTotpCode(value: string): string | null {
  const trimmed = value.trim();
  if (!/^\d{6}$/u.test(trimmed)) {
    return 'Enter the 6-digit code from your authenticator app';
  }
  return null;
}

/** A recovery code or authenticator code, as the verify schema accepts. */
export function validateSecondFactor(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length < 6 || trimmed.length > 32) {
    return 'Enter the code from your authenticator app or one of your recovery codes';
  }
  return null;
}

/** An emailed single-use token, as the confirm/reset schemas require (20-256 chars). */
export function validateToken(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length < 20 || trimmed.length > 256) {
    return 'This link is incomplete. Open the full link from the email again';
  }
  return null;
}

/** True when no validator produced a message, for building a submit guard. */
export function hasErrors(errors: Readonly<Record<string, string | null>>): boolean {
  return Object.values(errors).some((error) => error !== null);
}
