import type { MappedProviderEvent } from './payment-provider';

/** Pure mapping of a (signature-verified) Razorpay webhook body to a provider-neutral event. */
export type { MappedProviderEvent };
/** Metadata keys that may be persisted or logged from a provider payload. Everything else is dropped. */
export const SAFE_METADATA_KEYS = [
  'event',
  'created_at',
  'subscription_id',
  'checkout_id',
  'status',
  'current_start',
  'current_end',
  'payment_id',
  'invoice_id',
  'amount',
  'currency',
] as const;

export class WebhookMappingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookMappingError';
  }
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function reqString(o: Obj, key: string, ctx: string): string {
  const v = o[key];
  if (typeof v !== 'string' || v.length === 0)
    throw new WebhookMappingError(`${ctx}.${key} missing`);
  return v;
}

function reqEpoch(o: Obj, key: string, ctx: string): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    throw new WebhookMappingError(`${ctx}.${key} missing or invalid`);
  }
  return v;
}

function optEpoch(o: Obj, key: string, ctx: string): number | null {
  const v = o[key];
  if (v === undefined || v === null) return null;
  return reqEpoch(o, key, ctx);
}

function optString(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function entityOf(payload: Obj, name: string): Obj | null {
  const wrapper = payload[name];
  if (wrapper === undefined || wrapper === null) return null;
  if (!isObj(wrapper) || !isObj(wrapper.entity)) {
    throw new WebhookMappingError(`payload.${name}.entity malformed`);
  }
  return wrapper.entity;
}

function amountString(v: unknown): string {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return String(v);
  if (typeof v === 'string' && /^\d+$/.test(v)) return v;
  throw new WebhookMappingError('payment.amount missing or invalid');
}

export function mapWebhookEvent(rawBody: Buffer): MappedProviderEvent {
  let root: unknown;
  try {
    root = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new WebhookMappingError('body is not valid JSON');
  }
  if (!isObj(root)) throw new WebhookMappingError('body is not an object');

  const type = reqString(root, 'event', 'body');
  const createdAtEpochS = reqEpoch(root, 'created_at', 'body');
  if (!isObj(root.payload)) throw new WebhookMappingError('body.payload missing');
  const payload = root.payload;

  const sub = entityOf(payload, 'subscription');
  const pay = entityOf(payload, 'payment');
  const invoice = entityOf(payload, 'invoice');
  if (!sub && !pay) throw new WebhookMappingError('payload has no subscription or payment entity');

  let providerSubscriptionId: string | null = null;
  let providerStatus: string | null = null;
  let currentStartEpochS: number | null = null;
  let currentEndEpochS: number | null = null;
  let notesCheckoutId: string | null = null;
  if (sub) {
    providerSubscriptionId = reqString(sub, 'id', 'subscription');
    providerStatus = reqString(sub, 'status', 'subscription');
    currentStartEpochS = optEpoch(sub, 'current_start', 'subscription');
    currentEndEpochS = optEpoch(sub, 'current_end', 'subscription');
    // Razorpay sends `notes: []` when empty, so only read from a plain object.
    if (isObj(sub.notes)) notesCheckoutId = optString(sub.notes.checkout_id);
  }

  let payment: MappedProviderEvent['payment'] = null;
  if (pay) {
    const shortUrl = invoice ? optString(invoice.short_url) : null;
    payment = {
      id: reqString(pay, 'id', 'payment'),
      invoiceId: optString(pay.invoice_id) ?? (invoice ? optString(invoice.id) : null),
      amountMinor: amountString(pay.amount),
      currency: reqString(pay, 'currency', 'payment'),
      status: reqString(pay, 'status', 'payment'),
      createdAtEpochS: reqEpoch(pay, 'created_at', 'payment'),
      receiptUrl: shortUrl,
    };
    if (!providerSubscriptionId && !notesCheckoutId && isObj(pay.notes)) {
      notesCheckoutId = optString(pay.notes.checkout_id);
    }
  }

  return {
    // The provider event id travels in the X-Razorpay-Event-Id header, not the body.
    // The caller (webhook receiver) overwrites this with the verified header value.
    eventId: optString(root.id) ?? '',
    type,
    createdAtEpochS,
    providerSubscriptionId,
    notesCheckoutId,
    providerStatus,
    currentStartEpochS,
    currentEndEpochS,
    payment,
  };
}
