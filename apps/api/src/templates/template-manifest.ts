/**
 * Package-format constants used by the upload validator.
 *
 * The manifest *schema* lives in `@saas/contracts` (`templateManifestSchema`), because the package
 * format is a published contract an administrator needs in order to build a package outside this UI.
 * What stays here is the server-side policy: which files a package may contain, and the entry-size
 * ceiling. That split is deliberate — a schema describes what a manifest may *say*, while an
 * allowlist describes what this service will *accept*, and the second is not a promise to callers.
 */

export {
  TEMPLATE_MANIFEST_FILE_NAME as MANIFEST_FILE_NAME,
  TEMPLATE_PACKAGE_SCHEMA_VERSION,
  templateManifestSchema,
  type TemplateManifest,
} from '@saas/contracts';

import {
  TEMPLATE_PACKAGE_ALLOWED_EXTENSIONS,
  TEMPLATE_PACKAGE_ASSET_EXTENSIONS,
  TEMPLATE_PACKAGE_FORBIDDEN_EXTENSIONS,
} from '@saas/contracts';

export const ALLOWED_PACKAGE_EXTENSIONS: readonly string[] = TEMPLATE_PACKAGE_ALLOWED_EXTENSIONS;
export const ASSET_EXTENSIONS: readonly string[] = TEMPLATE_PACKAGE_ASSET_EXTENSIONS;
export const FORBIDDEN_PACKAGE_EXTENSIONS: readonly string[] =
  TEMPLATE_PACKAGE_FORBIDDEN_EXTENSIONS;
