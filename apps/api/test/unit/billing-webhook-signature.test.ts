import { createHmac } from 'node:crypto';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { verifyRazorpaySignature } from '../../src/billing/provider/signature';
import { mapWebhookEvent, WebhookMappingError } from '../../src/billing/provider/webhook-mapper';

const sign = (body: Buffer, secret: string) =>
  createHmac('sha256', secret).update(body).digest('hex');
const secretArb = fc.string({ minLength: 1, maxLength: 64 });
const bodyArb = fc.uint8Array({ minLength: 1, maxLength: 512 }).map((a) => Buffer.from(a));

describe('Property 9: Webhook signature round trip and tamper detection', () => {
  // **Property 9: Webhook signature round trip and tamper detection**
  // **Validates: Requirements 7.2, 7.3**
  it('accepts a correct signature', () => {
    fc.assert(
      fc.property(bodyArb, secretArb, (body, secret) => {
        expect(verifyRazorpaySignature(body, sign(body, secret), secret)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it('rejects any single-byte body mutation', () => {
    fc.assert(
      fc.property(
        bodyArb,
        secretArb,
        fc.nat(),
        fc.integer({ min: 1, max: 255 }),
        (body, secret, i, delta) => {
          const sig = sign(body, secret);
          const mutated = Buffer.from(body);
          const idx = i % mutated.length;
          mutated[idx] = ((mutated[idx] ?? 0) + delta) & 0xff;
          expect(verifyRazorpaySignature(mutated, sig, secret)).toBe(false);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('rejects a different secret', () => {
    fc.assert(
      fc.property(bodyArb, secretArb, secretArb, (body, s1, s2) => {
        fc.pre(s1 !== s2);
        expect(verifyRazorpaySignature(body, sign(body, s1), s2)).toBe(false);
      }),
      { numRuns: 200 },
    );
  });

  it('rejects malformed, truncated or garbage signatures without throwing', () => {
    fc.assert(
      fc.property(
        bodyArb,
        secretArb,
        fc.nat({ max: 63 }),
        fc.string(),
        (body, secret, cut, junk) => {
          const sig = sign(body, secret);
          expect(verifyRazorpaySignature(body, sig.slice(0, cut), secret)).toBe(false);
          expect(verifyRazorpaySignature(body, sig + 'a', secret)).toBe(false);
          expect(verifyRazorpaySignature(body, 'g'.repeat(64), secret)).toBe(false);
          expect(verifyRazorpaySignature(body, junk === sig ? '' : junk, secret)).toBe(false);
          expect(verifyRazorpaySignature(body, undefined, secret)).toBe(false);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe('mapWebhookEvent', () => {
  const body = (o: unknown) => Buffer.from(JSON.stringify(o));

  it('maps a subscription.charged event with receipt url', () => {
    const e = mapWebhookEvent(
      body({
        event: 'subscription.charged',
        created_at: 1700000000,
        payload: {
          subscription: {
            entity: {
              id: 'sub_1',
              status: 'active',
              current_start: 1,
              current_end: 2,
              notes: { checkout_id: 'c1' },
            },
          },
          payment: {
            entity: {
              id: 'pay_1',
              invoice_id: 'inv_1',
              amount: 49900,
              currency: 'INR',
              status: 'captured',
              created_at: 5,
            },
          },
          invoice: { entity: { id: 'inv_1', short_url: 'https://rzp.io/i/x' } },
        },
      }),
    );
    expect(e).toMatchObject({
      type: 'subscription.charged',
      providerSubscriptionId: 'sub_1',
      notesCheckoutId: 'c1',
      providerStatus: 'active',
      currentStartEpochS: 1,
      currentEndEpochS: 2,
      payment: { id: 'pay_1', amountMinor: '49900', receiptUrl: 'https://rzp.io/i/x' },
    });
  });

  it('has null receipt url without invoice and tolerates notes: []', () => {
    const e = mapWebhookEvent(
      body({
        event: 'subscription.activated',
        created_at: 1,
        payload: { subscription: { entity: { id: 's', status: 'active', notes: [] } } },
      }),
    );
    expect(e.payment).toBeNull();
    expect(e.notesCheckoutId).toBeNull();
  });

  it('throws a typed error on malformed JSON or missing fields', () => {
    expect(() => mapWebhookEvent(Buffer.from('{nope'))).toThrow(WebhookMappingError);
    expect(() => mapWebhookEvent(body({ event: 'x', created_at: 1, payload: {} }))).toThrow(
      WebhookMappingError,
    );
    expect(() => mapWebhookEvent(body({ created_at: 1, payload: {} }))).toThrow(
      WebhookMappingError,
    );
  });
});
