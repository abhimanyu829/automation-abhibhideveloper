/**
 * Object-key construction and validation.
 *
 * User-supplied paths must never reach object storage verbatim: `../` escapes,
 * absolute paths, control characters, and mixed separators are the classic route
 * to overwriting or reading another tenant's object. Keys are therefore built
 * from validated segments under a fixed namespace, and every read is checked
 * against the namespace it claims to belong to.
 */

export class ObjectKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ObjectKeyError';
  }
}

const NAMESPACE_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FORBIDDEN_SUBSTRINGS = ['..', '/', '\\'];

/** Validates a namespace (a fixed, code-controlled prefix such as `platform`). */
export function assertValidNamespace(namespace: string): void {
  if (!NAMESPACE_PATTERN.test(namespace)) {
    throw new ObjectKeyError('Object namespace must be a lowercase slug (2-32 characters)');
  }
}

/** Validates a single path segment supplied by an untrusted caller. */
export function assertValidSegment(segment: string): void {
  if (typeof segment !== 'string' || segment.length === 0) {
    throw new ObjectKeyError('Object key segment must be a non-empty string');
  }
  if (segment.trim() !== segment) {
    throw new ObjectKeyError('Object key segment must not contain leading or trailing whitespace');
  }
  for (const forbidden of FORBIDDEN_SUBSTRINGS) {
    if (segment.includes(forbidden)) {
      throw new ObjectKeyError(
        'Object key segment must not contain path separators or traversal sequences',
      );
    }
  }
  if (/[\r\n\t\0]/.test(segment)) {
    throw new ObjectKeyError('Object key segment must not contain control characters');
  }
  if (!SEGMENT_PATTERN.test(segment)) {
    throw new ObjectKeyError(
      'Object key segment must start with an alphanumeric character and contain only letters, digits, dot, underscore, or hyphen',
    );
  }
}

/**
 * Builds `namespace/segment/segment...` after validating every part.
 *
 * @throws {ObjectKeyError} when the namespace or any segment is unsafe.
 */
export function buildObjectKey(namespace: string, segments: readonly string[]): string {
  assertValidNamespace(namespace);
  if (segments.length === 0) {
    throw new ObjectKeyError('Object key requires at least one segment');
  }
  const validated = segments.map((segment) => {
    assertValidSegment(segment);
    return segment;
  });
  return [namespace, ...validated].join('/');
}

/**
 * Validates that a key belongs to the given namespace and is structurally safe.
 *
 * Used on every read so a key assembled anywhere in the codebase still cannot
 * escape the namespace it is supposed to live in.
 */
export function assertKeyInNamespace(key: string, namespace: string): void {
  assertValidNamespace(namespace);
  if (typeof key !== 'string' || key.length === 0) {
    throw new ObjectKeyError('Object key must be a non-empty string');
  }
  if (key.length > 1024) {
    throw new ObjectKeyError('Object key must be at most 1024 characters long');
  }
  if (key.startsWith('/') || key.includes('//') || key.includes('\\') || key.includes('..')) {
    throw new ObjectKeyError('Object key must not be absolute or contain traversal sequences');
  }
  const prefix = `${namespace}/`;
  if (!key.startsWith(prefix)) {
    throw new ObjectKeyError(`Object key must start with the "${prefix}" namespace`);
  }
  const rest = key.slice(prefix.length);
  if (rest.length === 0) {
    throw new ObjectKeyError('Object key must address an object inside the namespace');
  }
  for (const segment of rest.split('/')) {
    assertValidSegment(segment);
  }
}

/** Content types Phase 1 permits for stored objects. */
export const DEFAULT_ALLOWED_CONTENT_TYPES: readonly string[] = [
  'text/plain',
  'application/json',
  'text/csv',
  'application/pdf',
];

/** Rejects content types outside the allowlist (no wildcards, no empty values). */
export function assertAllowedContentType(
  contentType: string,
  allowed: readonly string[] = DEFAULT_ALLOWED_CONTENT_TYPES,
): void {
  if (typeof contentType !== 'string' || contentType.length === 0) {
    throw new ObjectKeyError('Object content type is required');
  }
  const normalized = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (normalized.includes('*')) {
    throw new ObjectKeyError('Object content type must not be a wildcard');
  }
  if (!allowed.includes(normalized)) {
    throw new ObjectKeyError(`Object content type is not permitted: ${normalized}`);
  }
}
