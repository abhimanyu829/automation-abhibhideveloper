import { describe, expect, it } from 'vitest';
import { codeForStatus, mapExceptionToError } from '../../src/common/filters/exception-mapper';
import { ValidationFailedError } from '../../src/common/errors/validation-failed.error';
import { parseReadinessQuery } from '../../src/health/readiness-query';
import { DEPENDENCY_NAMES } from '@saas/contracts';

/** Minimal Nest-like HttpException. */
function httpException(status: number, body: unknown) {
  return {
    getStatus: () => status,
    getResponse: () => body,
  };
}

describe('error code mapping (P1-API)', () => {
  it('P1-API-101 maps HTTP statuses onto the stable public code set', () => {
    expect(codeForStatus(400)).toBe('VALIDATION_ERROR');
    expect(codeForStatus(404)).toBe('NOT_FOUND');
    expect(codeForStatus(405)).toBe('METHOD_NOT_ALLOWED');
    expect(codeForStatus(413)).toBe('PAYLOAD_TOO_LARGE');
    expect(codeForStatus(415)).toBe('UNSUPPORTED_MEDIA_TYPE');
    expect(codeForStatus(429)).toBe('RATE_LIMITED');
    expect(codeForStatus(503)).toBe('SERVICE_UNAVAILABLE');
    expect(codeForStatus(500)).toBe('INTERNAL_ERROR');
    expect(codeForStatus(502)).toBe('INTERNAL_ERROR');
  });

  it('P1-API-102 maps an unknown 4xx onto a validation error rather than inventing a code', () => {
    expect(codeForStatus(418)).toBe('VALIDATION_ERROR');
  });
});

describe('exception mapping (P1-API)', () => {
  it('P1-API-103 maps a validation failure and keeps its field details', () => {
    const mapped = mapExceptionToError(
      new ValidationFailedError([{ path: 'deps', message: 'must be a comma-separated subset' }]),
    );

    expect(mapped).toEqual({
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      details: [{ path: 'deps', message: 'must be a comma-separated subset' }],
    });
  });

  it('P1-API-104 maps a Nest HttpException carrying a structured body', () => {
    const mapped = mapExceptionToError(
      httpException(404, { message: 'Resource not found', code: 'NOT_FOUND' }),
    );

    expect(mapped.status).toBe(404);
    expect(mapped.code).toBe('NOT_FOUND');
    expect(mapped.message).toBe('Resource not found');
  });

  it('P1-API-105 collapses an internal failure to a generic message', () => {
    const mapped = mapExceptionToError(
      httpException(503, { message: 'connect ECONNREFUSED 10.0.0.5:5432' }),
    );

    expect(mapped.status).toBe(503);
    expect(mapped.code).toBe('SERVICE_UNAVAILABLE');
    expect(mapped.message).toBe('Service temporarily unavailable');
    expect(mapped.message).not.toContain('10.0.0.5');
  });

  it('P1-API-106 never leaks an unexpected exception message or stack', () => {
    const error = new Error('password authentication failed for user "saas_app"');
    const mapped = mapExceptionToError(error);

    expect(mapped).toEqual({
      status: 500,
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred',
    });
  });

  it('P1-API-107 derives a status from an SDK-style error metadata block', () => {
    const mapped = mapExceptionToError({
      $metadata: { httpStatusCode: 403 },
      name: 'AccessDenied',
    });

    expect(mapped.status).toBe(403);
    expect(mapped.code).toBe('VALIDATION_ERROR');
    expect(mapped.message).toBe('Access denied');
  });

  it('P1-API-108 ignores a nonsense status on a thrown object', () => {
    expect(mapExceptionToError({ status: 42 }).status).toBe(500);
    expect(mapExceptionToError({ status: 700 }).status).toBe(500);
  });

  it('P1-API-109 does not echo an unbounded message from an exception body', () => {
    const mapped = mapExceptionToError(httpException(400, { message: 'x'.repeat(2000) }));

    expect(mapped.message).toBe('Request validation failed');
  });

  it('P1-API-110 ignores malformed detail entries', () => {
    const mapped = mapExceptionToError(
      httpException(400, {
        message: 'bad input',
        details: [{ path: 'a', message: 'b' }, { path: 1 }, 'nope'],
      }),
    );

    expect(mapped.details).toEqual([{ path: 'a', message: 'b' }]);
  });
});

describe('readiness query parsing (P1-API)', () => {
  it('P1-API-111 defaults to every dependency', () => {
    expect(parseReadinessQuery({})).toEqual(DEPENDENCY_NAMES);
    expect(parseReadinessQuery(undefined)).toEqual(DEPENDENCY_NAMES);
  });

  it('P1-API-112 selects a subset and preserves the canonical order', () => {
    expect(parseReadinessQuery({ deps: 'storage,database' })).toEqual(['database', 'storage']);
  });

  it('P1-API-113 de-duplicates repeated names and ignores empty tokens', () => {
    expect(parseReadinessQuery({ deps: ' redis , ,redis, ' })).toEqual(['redis']);
  });

  it('P1-API-114 rejects an unknown dependency with a helpful message', () => {
    try {
      parseReadinessQuery({ deps: 'database,mysql' });
      throw new Error('expected validation to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationFailedError);
      const details = (error as ValidationFailedError).details;
      expect(details[0]?.path).toBe('deps');
      expect(details[0]?.message).toContain('database, redis, storage');
    }
  });

  it('P1-API-115 rejects a non-string and an over-long value', () => {
    expect(() => parseReadinessQuery({ deps: ['database'] })).toThrow(ValidationFailedError);
    expect(() => parseReadinessQuery({ deps: 'a'.repeat(201) })).toThrow(ValidationFailedError);
  });

  it('P1-API-116 treats an empty value as "all dependencies"', () => {
    expect(parseReadinessQuery({ deps: '   ' })).toEqual(DEPENDENCY_NAMES);
  });
});
