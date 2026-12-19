import { entitlementValuesSchema, type EntitlementValues } from '@saas/contracts';

export type EntitlementValidationResult =
  | { readonly ok: true; readonly value: EntitlementValues }
  | { readonly ok: false; readonly errors: readonly string[] };

/**
 * Pure entitlement-map validation (Requirements 3.1-3.3). Only the five known
 * capabilities are accepted and each value must match its type and range.
 */
export function validateEntitlements(input: unknown): EntitlementValidationResult {
  const parsed = entitlementValuesSchema.safeParse(input);
  if (parsed.success) return { ok: true, value: parsed.data };
  const errors = parsed.error.issues.map((i) =>
    i.code === 'unrecognized_keys'
      ? `unknown capability: ${(i as { keys: string[] }).keys.join(',')}`
      : i.path.join('.') || 'entitlements',
  );
  return { ok: false, errors };
}
