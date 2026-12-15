import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ALLOWED_CONTENT_TYPES,
  ObjectKeyError,
  assertAllowedContentType,
  assertKeyInNamespace,
  assertValidNamespace,
  assertValidSegment,
  buildObjectKey,
} from '../../src/storage/object-key';

describe('object key construction (P1-STO)', () => {
  it('P1-STO-001 builds a namespaced key from validated segments', () => {
    expect(buildObjectKey('platform', ['avatars', 'abc-123.png'])).toBe(
      'platform/avatars/abc-123.png',
    );
  });

  it('P1-STO-002 rejects a namespace that is not a lowercase slug', () => {
    expect(() => assertValidNamespace('Platform')).toThrow(ObjectKeyError);
    expect(() => assertValidNamespace('../etc')).toThrow(ObjectKeyError);
    expect(() => assertValidNamespace('')).toThrow(ObjectKeyError);
  });

  it.each([
    ['traversal sequence', '..'],
    ['forward slash', 'a/b'],
    ['backslash', 'a\\b'],
    ['empty string', ''],
    ['leading whitespace', ' a'],
    ['trailing whitespace', 'a '],
    ['leading dot', '.hidden'],
    ['newline', 'a\nb'],
    ['null byte', 'a\u0000b'],
  ])('P1-STO-003 rejects a segment containing a %s', (_label, segment) => {
    expect(() => assertValidSegment(segment)).toThrow(ObjectKeyError);
  });

  it('P1-STO-004 refuses to build a key with no segments', () => {
    expect(() => buildObjectKey('platform', [])).toThrow(ObjectKeyError);
  });

  it('P1-STO-005 refuses to build a key when any single segment is unsafe', () => {
    expect(() => buildObjectKey('platform', ['ok', '../escape'])).toThrow(ObjectKeyError);
  });
});

describe('object key namespace enforcement (P1-STO)', () => {
  it('P1-STO-006 accepts a key inside the namespace', () => {
    expect(() => assertKeyInNamespace('platform/reports/2026.csv', 'platform')).not.toThrow();
  });

  it.each([
    ['another tenant namespace', 'tenant-abc/reports/2026.csv'],
    ['no namespace', 'reports/2026.csv'],
    ['namespace prefix confusion', 'platform-other/reports/2026.csv'],
    ['traversal', 'platform/../tenant-abc/reports.csv'],
    ['absolute path', '/platform/reports.csv'],
    ['backslash', 'platform\\reports.csv'],
    ['double slash', 'platform//reports.csv'],
    ['namespace only', 'platform'],
  ])('P1-STO-007 rejects a key that is %s', (_label, key) => {
    expect(() => assertKeyInNamespace(key, 'platform')).toThrow(ObjectKeyError);
  });

  it('P1-STO-008 rejects an over-long key', () => {
    expect(() => assertKeyInNamespace(`platform/${'a'.repeat(1100)}`, 'platform')).toThrow(
      ObjectKeyError,
    );
  });
});

describe('object content type policy (P1-STO)', () => {
  it('P1-STO-009 accepts the documented content types, including parameters', () => {
    for (const contentType of DEFAULT_ALLOWED_CONTENT_TYPES) {
      expect(() => assertAllowedContentType(contentType)).not.toThrow();
    }
    expect(() => assertAllowedContentType('application/json; charset=utf-8')).not.toThrow();
    expect(() => assertAllowedContentType('TEXT/CSV')).not.toThrow();
  });

  it('P1-STO-010 rejects an executable or unknown content type', () => {
    expect(() => assertAllowedContentType('application/x-sh')).toThrow(ObjectKeyError);
    expect(() => assertAllowedContentType('text/html')).toThrow(ObjectKeyError);
    expect(() => assertAllowedContentType('')).toThrow(ObjectKeyError);
  });

  it('P1-STO-011 rejects a wildcard content type', () => {
    expect(() => assertAllowedContentType('*/*')).toThrow(ObjectKeyError);
    expect(() => assertAllowedContentType('image/*')).toThrow(ObjectKeyError);
  });

  it('P1-STO-012 honours a caller-supplied allowlist', () => {
    expect(() => assertAllowedContentType('image/png', ['image/png'])).not.toThrow();
    expect(() => assertAllowedContentType('image/png')).toThrow(ObjectKeyError);
  });
});
