import { describe, expect, it } from 'vitest';
import { ServiceUnavailableException, InternalServerErrorException } from '@nestjs/common';
import { mapExceptionToError } from '../../src/common/filters/exception-mapper';

/**
 * The envelope must keep two things apart for a 5xx.
 *
 * The message is always collapsed: exception text, SQL, and driver output are never
 * returned. The code is not collapsed, because it belongs to the closed public
 * catalogue and several operational outcomes are distinguishable only by it. Before
 * this was pinned, `codeForStatus` overwrote every 5xx code, so a mail provider that
 * was never configured reached the browser as an anonymous `SERVICE_UNAVAILABLE` and a
 * client could not tell "we cannot send email" from "the process is broken".
 */
describe('exception mapper error codes (P4-SEC)', () => {
  it('VER-058 reports a mail configuration failure as MAIL_UNAVAILABLE, not a bare 503', () => {
    const exception = new ServiceUnavailableException({
      code: 'MAIL_UNAVAILABLE',
      message: 'Email delivery is not configured',
      internals: 'smtp: connect ECONNREFUSED 127.0.0.1:25',
    });

    const mapped = mapExceptionToError(exception);

    expect(mapped.status).toBe(503);
    expect(mapped.code).toBe('MAIL_UNAVAILABLE');
    // The operational code survives; the detail that explained it does not.
    expect(mapped.message).toBe('Service temporarily unavailable');
    expect(JSON.stringify(mapped)).not.toContain('ECONNREFUSED');
  });

  it('VER-058 distinguishes an unconfigured mail provider from an unconfigured dependency', () => {
    const mail = mapExceptionToError(
      new ServiceUnavailableException({ code: 'MAIL_UNAVAILABLE', message: 'no provider' }),
    );
    const dependency = mapExceptionToError(
      new ServiceUnavailableException({
        code: 'DEPENDENCY_UNAVAILABLE',
        message: 'redis down',
      }),
    );

    expect(mail.code).toBe('MAIL_UNAVAILABLE');
    expect(dependency.code).toBe('DEPENDENCY_UNAVAILABLE');
    expect(mail.code).not.toBe(dependency.code);
  });

  it('SEC-213 refuses to emit a code that is not in the public catalogue', () => {
    const exception = new InternalServerErrorException({
      code: 'SMTP_PASSWORD_REJECTED',
      message: 'auth failed for relay user',
      details: [{ path: 'smtp.password', message: 'hunter2' }],
    });

    const mapped = mapExceptionToError(exception);

    expect(mapped.code).toBe('INTERNAL_ERROR');
    expect(mapped.message).toBe('Unexpected server error');
    expect(mapped.details).toBeUndefined();
    expect(JSON.stringify(mapped)).not.toContain('SMTP_PASSWORD_REJECTED');
    expect(JSON.stringify(mapped)).not.toContain('hunter2');
  });

  it('SEC-213 still collapses an unstructured 5xx to INTERNAL_ERROR', () => {
    const mapped = mapExceptionToError(new Error('select * from users where token = $1 failed'));

    expect(mapped.status).toBe(500);
    expect(mapped.code).toBe('INTERNAL_ERROR');
    expect(mapped.message).toBe('An unexpected error occurred');
    expect(JSON.stringify(mapped)).not.toContain('select *');
  });

  it('SEC-213 does not let a structured 4xx code drift outside the catalogue', () => {
    const mapped = mapExceptionToError(new ServiceUnavailableException({ code: 'NOT_A_CODE' }));

    expect(mapped.code).toBe('SERVICE_UNAVAILABLE');
  });
});
