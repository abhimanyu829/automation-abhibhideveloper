import { inspect } from 'node:util';
import { HttpStatus } from '@nestjs/common';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  PROVIDER_ERROR_CODES,
  ProviderError,
  providerErrorFromFailure,
  providerErrorFromTransport,
  providerErrorToHttpException,
} from '../../src/billing/provider/provider.errors';

// Digits and '#' never occur in the fixed messages, so a hit is a real leak, not a coincidence.
const secretString = fc.string({
  unit: fc.constantFrom(...'0123456789#'.split('')),
  minLength: 12,
  maxLength: 32,
});

describe('provider errors', () => {
  // **Property 8: Provider errors are sanitised**
  // **Validates: Requirements 6.3, 6.7**
  it('Property 8: no rendering of a failure contains credentials, headers or the raw body', async () => {
    await fc.assert(
      fc.property(
        fc.record({
          keyId: secretString,
          keySecret: secretString,
          webhookSecret: secretString,
          bodyNoise: secretString,
          status: fc.integer({ min: 100, max: 599 }),
          viaTransport: fc.boolean(),
        }),
        ({ keyId, keySecret, webhookSecret, bodyNoise, status, viaTransport }) => {
          const rawBody = JSON.stringify({
            error: { description: `${keyId} ${keySecret}`, noise: bodyNoise },
            hook: webhookSecret,
          });
          const headers = {
            authorization: `Basic ${keyId}:${keySecret}`,
            'x-razorpay-signature': webhookSecret,
          };
          const error = viaTransport
            ? providerErrorFromTransport(
                Object.assign(new Error(`${rawBody} ${headers.authorization}`), {
                  cause: { rawBody, headers },
                }),
              )
            : providerErrorFromFailure({ status, body: rawBody, headers });

          const rendered = [
            error.message,
            error.stack ?? '',
            JSON.stringify(error),
            String(error),
            inspect(error, { depth: 10, showHidden: true }),
            JSON.stringify(providerErrorToHttpException(error).getResponse()),
          ];
          const forbidden = [
            keyId,
            keySecret,
            webhookSecret,
            bodyNoise,
            rawBody,
            headers.authorization,
          ];
          for (const text of rendered) {
            for (const value of forbidden) {
              expect(text.includes(value)).toBe(false);
            }
          }
          expect((error as { cause?: unknown }).cause).toBeUndefined();
        },
      ),
      { numRuns: 200 },
    );
  });

  it('keeps only a valid HTTP status', () => {
    expect(new ProviderError('unavailable', 503).httpStatus).toBe(503);
    expect(new ProviderError('unavailable', 99_999).httpStatus).toBeNull();
    expect(new ProviderError('unavailable', Number.NaN).httpStatus).toBeNull();
  });

  it('maps statuses to codes', () => {
    expect(providerErrorFromFailure({ status: 401 }).code).toBe('credentials_rejected');
    expect(providerErrorFromFailure({ status: 404 }).code).toBe('not_found');
    expect(providerErrorFromFailure({ status: 429 }).code).toBe('rate_limited');
    expect(providerErrorFromFailure({ status: 502 }).code).toBe('unavailable');
    expect(providerErrorFromFailure({ status: 400 }).code).toBe('request_rejected');
    expect(
      providerErrorFromTransport(Object.assign(new Error('x'), { name: 'TimeoutError' })).code,
    ).toBe('timeout');
  });

  it('maps not_configured to 503 and every other code to 502', () => {
    for (const code of PROVIDER_ERROR_CODES) {
      const http = providerErrorToHttpException(new ProviderError(code));
      if (code === 'not_configured') {
        expect(http.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
        expect(http.getResponse()).toMatchObject({ code: 'BILLING_NOT_CONFIGURED' });
      } else {
        expect(http.getStatus()).toBe(HttpStatus.BAD_GATEWAY);
        expect(http.getResponse()).toMatchObject({ code: 'BILLING_PROVIDER_UNAVAILABLE' });
      }
    }
  });
});
