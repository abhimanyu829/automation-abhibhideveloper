import { createHmac, timingSafeEqual } from 'node:crypto';

const HEX_SHA256 = /^[0-9a-fA-F]{64}$/;

/**
 * Verifies a Razorpay webhook signature: hex HMAC-SHA256 of the raw body keyed by the
 * webhook secret, compared in constant time. Never throws; any garbage input yields false.
 */
export function verifyRazorpaySignature(
  rawBody: Buffer,
  signatureHeader: string | undefined | null,
  secret: string,
): boolean {
  try {
    if (!Buffer.isBuffer(rawBody) || typeof secret !== 'string' || secret.length === 0) {
      return false;
    }
    if (typeof signatureHeader !== 'string' || !HEX_SHA256.test(signatureHeader)) {
      return false;
    }
    const expected = createHmac('sha256', secret).update(rawBody).digest();
    const provided = Buffer.from(signatureHeader, 'hex');
    if (provided.length !== expected.length) return false;
    return timingSafeEqual(expected, provided);
  } catch {
    return false;
  }
}
