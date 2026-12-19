import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ApiErrorCode, ApiErrorDetail, TemplateValidationFinding } from '@saas/contracts';

/**
 * The template marketplace's refusals.
 *
 * Same two rules as the tenancy slice, and for the same reasons: the message is generic and the
 * machine-readable token lives in `code`/`details`, so a refusal never becomes an oracle. Two of
 * these need a note of their own:
 *
 *  - `TEMPLATE_NOT_FOUND` is what a *customer* receives for a draft, an archived template, or an
 *    identifier that never existed. The customer surface cannot distinguish them, because
 *    distinguishing them would turn the marketplace into a way to enumerate unpublished work. Staff
 *    reads get `TEMPLATE_NOT_PUBLISHED` instead, because staff are entitled to know which of the two
 *    happened.
 *  - `TEMPLATE_DEPLOYMENT_UNAVAILABLE` is **not** an exception here. Deployment readiness is a 200
 *    response with `ready: false` and a reason; an HTTP error would suggest the request was wrong
 *    when in fact the environment is.
 */

function refusalBody(
  code: ApiErrorCode,
  message: string,
  path: string,
  reason: string,
  details?: readonly ApiErrorDetail[],
): { code: ApiErrorCode; message: string; reason: string; details: ApiErrorDetail[] } {
  return {
    code,
    message,
    reason,
    details: details === undefined ? [{ path, message: reason }] : [...details],
  };
}

/** No template or version answers to this identifier, from this caller's point of view. */
export class TemplateNotFoundError extends NotFoundException {
  constructor() {
    super(
      refusalBody('TEMPLATE_NOT_FOUND', 'Template not found', 'template', 'template_not_found'),
    );
    this.name = 'TemplateNotFoundError';
  }
}

/**
 * The template exists and the caller may see it, but it is not published.
 *
 * Only raised for a caller holding the staff read permission; a customer receives
 * `TemplateNotFoundError` so that unpublished work cannot be enumerated.
 */
export class TemplateNotPublishedError extends NotFoundException {
  constructor() {
    super(
      refusalBody(
        'TEMPLATE_NOT_PUBLISHED',
        'Template is not published',
        'template',
        'template_not_published',
      ),
    );
    this.name = 'TemplateNotPublishedError';
  }
}

/** The version does not belong to the template, or has never existed. */
export class TemplateVersionNotFoundError extends NotFoundException {
  constructor() {
    super(
      refusalBody(
        'TEMPLATE_VERSION_NOT_FOUND',
        'Template version not found',
        'version',
        'template_version_not_found',
      ),
    );
    this.name = 'TemplateVersionNotFoundError';
  }
}

/** The package failed static validation. The findings are the answer, so they are the `details`. */
export class TemplatePackageInvalidError extends BadRequestException {
  readonly findings: readonly TemplateValidationFinding[];

  constructor(findings: readonly TemplateValidationFinding[]) {
    const errors = findings.filter((finding) => finding.severity === 'error');
    super(
      refusalBody(
        'TEMPLATE_PACKAGE_INVALID',
        'The template package did not pass validation',
        'package',
        errors[0]?.code ?? 'package_invalid',
        findings.slice(0, 50).map((finding) => ({
          path: finding.path === null ? 'package' : finding.path,
          message: finding.message,
        })),
      ),
    );
    this.name = 'TemplatePackageInvalidError';
    this.findings = findings;
  }
}

/** The upload is larger than the configured ceiling, or larger than storage can hold. */
export class TemplatePackageTooLargeError extends PayloadTooLargeException {
  constructor(limitBytes: number) {
    super(
      refusalBody(
        'TEMPLATE_PACKAGE_TOO_LARGE',
        'The template package is too large',
        'package',
        `package_too_large:${limitBytes}`,
      ),
    );
    this.name = 'TemplatePackageTooLargeError';
  }
}

/**
 * A stored version cannot be changed.
 *
 * Raised when an upload repeats a version string that already exists, which is the only way to try:
 * there is no update route for a version, and the table has no UPDATE policy. The answer names the
 * remedy instead of suggesting the request was malformed.
 */
export class TemplateVersionImmutableError extends ConflictException {
  constructor(version: string) {
    super(
      refusalBody(
        'TEMPLATE_VERSION_IMMUTABLE',
        'This version already exists and cannot be replaced; upload a new version',
        'version',
        `version_exists:${version}`,
      ),
    );
    this.name = 'TemplateVersionImmutableError';
  }
}

/**
 * A template write affected no row.
 *
 * Under `FORCE ROW LEVEL SECURITY` a refused insert or update affects zero rows instead of raising,
 * so a service that ignored `rowCount` would report success for a write the database dropped. The
 * tenancy slice has the same helper with its own reason union; this one exists because a template is
 * not a tenancy resource and borrowing that union would have meant widening it with a key that has
 * nothing to do with tenants.
 */
export function assertTemplateWritten(rowCount: number | null | undefined): void {
  if ((rowCount ?? 0) !== 1) {
    throw new ServiceUnavailableException({
      code: 'DEPENDENCY_UNAVAILABLE' as ApiErrorCode,
      message: 'The template change could not be stored',
      reason: 'template_write_refused',
      details: [{ path: 'template', message: 'template_write_refused' }],
    });
  }
}
