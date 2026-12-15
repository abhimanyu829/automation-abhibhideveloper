import type { ArgumentMetadata, PipeTransform } from '@nestjs/common';
import type { ApiErrorDetail } from '@saas/contracts';
import { ValidationFailedError } from '../errors/validation-failed.error';

/**
 * Minimal structural shape of a Zod schema.
 *
 * Declared locally rather than importing Zod's internal types so validation
 * pipes keep working across Zod major versions (the `safeParse` contract has
 * been stable for years, the class hierarchy has not).
 */
export interface ParseableSchema<Output> {
  safeParse(input: unknown):
    | { readonly success: true; readonly data: Output }
    | {
        readonly success: false;
        readonly error: {
          readonly issues: ReadonlyArray<{
            readonly path: ReadonlyArray<PropertyKey>;
            readonly message: string;
          }>;
        };
      };
}

/** Converts Zod issues into bounded, client-safe error details. */
export function toErrorDetails(
  issues: ReadonlyArray<{ readonly path: ReadonlyArray<PropertyKey>; readonly message: string }>,
  fallbackPath = 'request',
): ApiErrorDetail[] {
  return issues.slice(0, 50).map((issue) => {
    const path = issue.path.length === 0 ? fallbackPath : issue.path.map(String).join('.');
    return {
      path: path.slice(0, 256),
      message: issue.message.slice(0, 512),
    };
  });
}

/**
 * Validates an inbound value (query, body, or params) against a schema and
 * throws a `ValidationFailedError` carrying structured details.
 */
export class ZodValidationPipe<Output> implements PipeTransform<unknown, Output> {
  private readonly schema: ParseableSchema<Output>;
  private readonly fallbackPath: string;

  constructor(schema: ParseableSchema<Output>, fallbackPath = 'request') {
    this.schema = schema;
    this.fallbackPath = fallbackPath;
  }

  transform(value: unknown, _metadata?: ArgumentMetadata): Output {
    const result = this.schema.safeParse(value);
    if (!result.success) {
      throw new ValidationFailedError(toErrorDetails(result.error.issues, this.fallbackPath));
    }
    return result.data;
  }
}
