import { HttpException, HttpStatus } from '@nestjs/common';
import type { ApiErrorCode } from '@saas/contracts';

/**
 * The AI control plane's refusals.
 *
 * Each one is a distinct code rather than `FORBIDDEN`, because the caller's next action differs:
 * a disallowed model is an operator conversation, an exhausted budget is an owner conversation, and a
 * gateway that cannot be reached is a platform problem. Collapsing them would leave the UI unable to
 * say anything true, which is the failure mode Phase 7 is most exposed to.
 *
 * Nothing in this file ever carries a credential, an upstream URL, or a provider's error body.
 */

function refusal(
  status: number,
  code: ApiErrorCode,
  message: string,
  reason?: string,
): HttpException {
  return new HttpException(
    {
      code,
      message,
      ...(reason === undefined ? {} : { details: [{ path: 'ai', message: reason.slice(0, 512) }] }),
    },
    status,
  );
}

/** No provider configuration matches. Staff-facing only. */
export function aiProviderNotFound(): HttpException {
  return refusal(
    HttpStatus.NOT_FOUND,
    'AI_PROVIDER_NOT_FOUND',
    'No such AI provider configuration',
  );
}

/** No model alias matches. Staff-facing only: a caller gets `AI_MODEL_NOT_ALLOWED` instead. */
export function aiModelNotFound(): HttpException {
  return refusal(HttpStatus.NOT_FOUND, 'AI_MODEL_NOT_FOUND', 'No such AI model alias');
}

/** The alias exists and is enabled, but this workspace's policy does not include it. */
export function aiModelNotAllowed(): HttpException {
  return aiModelNotAllowedReason('model_not_in_policy');
}

/**
 * The same refusal code with an explicit reason.
 *
 * The two causes are genuinely different: `model_not_in_policy` is a policy decision an administrator
 * made, while `model_not_in_catalogue` means the policy names a model that is missing or disabled — a
 * configuration fault that would otherwise look like a tenant asking for something it was never given.
 */
export function aiModelNotAllowedReason(reason: string): HttpException {
  return refusal(
    HttpStatus.FORBIDDEN,
    'AI_MODEL_NOT_ALLOWED',
    'That model is not available to this workspace',
    reason,
  );
}

/** The workspace has no policy, or its policy disables AI. Fail closed, always. */
export function aiAccessDisabled(reason: string): HttpException {
  return refusal(
    HttpStatus.FORBIDDEN,
    'AI_ACCESS_DISABLED',
    'AI is not enabled for this workspace',
    reason,
  );
}

/** The hard budget for the current period would be exceeded by this request. */
export function aiBudgetExhausted(): HttpException {
  return refusal(
    HttpStatus.PAYMENT_REQUIRED,
    'AI_BUDGET_EXHAUSTED',
    'The AI budget for this workspace is exhausted for the current period',
    'budget_exhausted',
  );
}

/** The gateway could not be reached, timed out, or answered in a way this API cannot use. */
export function aiGatewayUnavailable(reason: string): HttpException {
  return refusal(
    HttpStatus.SERVICE_UNAVAILABLE,
    'AI_GATEWAY_UNAVAILABLE',
    'The AI service is temporarily unavailable',
    reason,
  );
}

/** The gateway (or the provider behind it) refused the request itself. */
export function aiGatewayRejected(reason: string): HttpException {
  return refusal(
    HttpStatus.BAD_GATEWAY,
    'AI_GATEWAY_REJECTED',
    'The AI service rejected the request',
    reason,
  );
}

/** The presented key is unknown, revoked, or expired. Deliberately one code for all three. */
export function aiKeyInvalid(reason: string): HttpException {
  return refusal(
    HttpStatus.UNAUTHORIZED,
    'AI_KEY_INVALID',
    'The AI access key is not valid',
    reason,
  );
}

/** Staff configuration error that is not a validation failure, e.g. a dependency still in use. */
export function aiConflict(reason: string): HttpException {
  return refusal(
    HttpStatus.CONFLICT,
    'CONFLICT',
    'The request conflicts with the current state of the AI configuration',
    reason,
  );
}

/** The gateway answered without a usable completion. Never includes the upstream body. */
export function aiGatewayShapeError(): HttpException {
  return refusal(
    HttpStatus.BAD_GATEWAY,
    'AI_GATEWAY_REJECTED',
    'The AI service returned a response this platform could not use',
    'response_shape_invalid',
  );
}
