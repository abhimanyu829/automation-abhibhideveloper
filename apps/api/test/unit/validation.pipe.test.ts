import { describe, expect, it } from 'vitest';
import { apiErrorSchema } from '@saas/contracts';
import {
  ZodValidationPipe,
  toErrorDetails,
  type ParseableSchema,
} from '../../src/common/pipes/zod-validation.pipe';
import { ValidationFailedError } from '../../src/common/errors/validation-failed.error';

/**
 * The validation pipe is shared infrastructure: Phase 2 endpoints will use it for
 * every request body and query. These tests pin the behaviour it must provide
 * before it starts guarding real input.
 */

/** An array schema that fails many times, to exercise the detail bound. */
const strictSchema: ParseableSchema<{ ok: true }> = {
  safeParse: (input) =>
    input === 'valid'
      ? { success: true, data: { ok: true } }
      : {
          success: false,
          error: {
            issues: [{ path: ['field'], message: 'is invalid' }],
          },
        },
};

describe('request validation pipe', () => {
  it('P1-API-013 returns the parsed value when the input is valid', () => {
    const pipe = new ZodValidationPipe(strictSchema);

    expect(pipe.transform('valid')).toEqual({ ok: true });
  });

  it('P1-API-013 rejects an invalid value with a structured, client-safe error', () => {
    const pipe = new ZodValidationPipe(strictSchema);

    expect(() => pipe.transform('invalid')).toThrow(ValidationFailedError);

    try {
      pipe.transform('invalid');
      expect.unreachable('the pipe must reject an invalid payload');
    } catch (error) {
      const details = (error as ValidationFailedError).details;
      expect(details).toEqual([{ path: 'field', message: 'is invalid' }]);
      expect((error as Error).message).not.toContain('invalid value');
    }
  });

  it('P1-API-013 validates against a real shared contract schema', () => {
    // The pipe's structural schema contract keeps it independent of Zod's class
    // hierarchy, so a shared contract schema plugs straight in.
    const pipe = new ZodValidationPipe(
      apiErrorSchema as unknown as ParseableSchema<Record<string, unknown>>,
    );

    const valid = {
      code: 'NOT_FOUND',
      message: 'No such resource',
      requestId: null,
    };
    expect(pipe.transform(valid)).toMatchObject(valid);

    expect(() => pipe.transform({ code: 'NOT_A_REAL_CODE', message: '' })).toThrow(
      ValidationFailedError,
    );
  });

  it('P1-API-014 error details are bounded and truncated, never reflected in full', () => {
    const issues = Array.from({ length: 80 }, (_unused, index) => ({
      path: [`field${index}` as PropertyKey],
      message: 'x'.repeat(2000),
    }));

    const details = toErrorDetails(issues);

    // At most 50 issues reach the client, and each string is capped.
    expect(details).toHaveLength(50);
    for (const detail of details) {
      expect(detail.message.length).toBeLessThanOrEqual(512);
      expect(detail.path.length).toBeLessThanOrEqual(256);
    }
  });

  it('P1-API-014 an issue with no path is attributed to the request itself', () => {
    expect(toErrorDetails([{ path: [], message: 'is invalid' }], 'request')).toEqual([
      { path: 'request', message: 'is invalid' },
    ]);
  });
});
