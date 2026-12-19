import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { AiChatCompletionRequest, AiChatCompletionResponse } from '@saas/contracts';
import { RateLimitService } from '../auth/rate-limit.service';
import { rateLimited } from '../auth/auth-errors';
import type { AppConfig } from '../config/parse-env';
import { APP_CONFIG } from '../config/config.module';
import { AuditService } from '../audit/audit.service';
import { EntitlementResolver } from '../entitlements/entitlement.resolver';
import { QuotaExceededError, QuotaUnavailableError } from '../usage/quota.errors';
import { QuotaService } from '../usage/quota.service';
import { AiGatewayClient, type AiGatewayResult } from './ai-gateway.client';
import { AiPolicyResolver, type AiResolvedPolicy } from './ai-policy.service';
import { AiUsageService, periodOf, type AiReservation } from './ai-usage.service';
import { computeCost, estimatePromptTokens, estimateReservation } from './ai.cost';
import { aiGatewayUnavailable } from './ai.errors';
import type { AiPrincipal } from './ai-principal.guard';

/**
 * The request path: identity → workspace check → policy → rate limit → budget → upstream → settle.
 *
 * The order is the design. Everything that can refuse without spending money happens first, and the
 * one step that costs money (the upstream call) happens after a reservation has been written. Settlement
 * runs on every outcome, including refusals after the reservation, so a workspace cannot be locked out
 * of its budget by a provider timeout.
 *
 * Content discipline: prompt and completion text pass through this method and are never logged and never
 * stored. The ledger row carries counts, model, latency, status and cost — nothing that could reconstruct
 * what a tenant asked.
 */

export interface AiRuntimeResult {
  readonly response: AiChatCompletionResponse;
}

@Injectable()
export class AiRuntimeService {
  constructor(
    @Inject(AiPolicyResolver) private readonly policies: AiPolicyResolver,
    @Inject(AiUsageService) private readonly usage: AiUsageService,
    @Inject(AiGatewayClient) private readonly gateway: AiGatewayClient,
    @Inject(RateLimitService) private readonly rateLimits: RateLimitService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(EntitlementResolver) private readonly entitlements: EntitlementResolver,
    @Inject(QuotaService) private readonly quota: QuotaService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Performs one chat completion.
   *
   * The request id is generated here and returned; it is the idempotency key for the ledger, so a
   * client retry with the same idempotency header cannot double-charge. (The header is read by the
   * controller and passed in, because the id must be stable across a retry.)
   */
  async complete(params: {
    readonly principal: AiPrincipal;
    readonly workspaceId: string;
    readonly request: AiChatCompletionRequest;
    readonly requestId: string;
  }): Promise<AiChatCompletionResponse> {
    const { principal, request, requestId } = params;

    // 1. Policy and model. Any refusal here is free.
    const policy = await this.policies.resolve({
      userId: principal.scopeUserId,
      tenantId: principal.tenantId,
      workspaceId: params.workspaceId,
      requestedModel: params.request.model,
      requestId,
    });

    const maxOutputTokens = this.effectiveMaxOutputTokens(policy, request.maxOutputTokens);

    // 2. Rate limit, on the workspace bucket. A module-level limiter: the point is fairness between
    //    tenants and protection of the provider quota, not per-key accounting.
    const decision = await this.rateLimits.consume({
      key: `saas:ai:rpm:${params.workspaceId}`,
      policy: { maxAttempts: policy.requestsPerMinute, windowSeconds: 60 },
    });
    if (!decision.allowed) {
      throw rateLimited(decision.retryAfterSeconds);
    }

    // 2b. Plan token quota (Phase 9). Reserved before the budget reservation so a refusal has no side
    //     effects; released on every path that does not end in a settled completion.
    const quotaReservation = await this.reserveQuota(
      principal,
      params.workspaceId,
      requestId,
      maxOutputTokens,
    );
    try {
      const response = await this.proceed(params, policy, maxOutputTokens);
      if (quotaReservation !== null) {
        try {
          await this.quota.settle(
            principal.tenantId,
            principal.scopeUserId,
            quotaReservation,
            BigInt(response.usage.totalTokens ?? 0),
          );
        } catch {
          // The completion is already paid for; an unsettled reservation expires on its own.
        }
      }
      return response;
    } catch (error) {
      if (quotaReservation !== null) {
        try {
          await this.quota.release(
            principal.tenantId,
            principal.scopeUserId,
            quotaReservation,
            'request_failed',
          );
        } catch {
          // Must not mask the original failure.
        }
      }
      throw error;
    }
  }

  /** Returns the reservation id, or null when quota does not apply (flag off, or no numeric limit). */
  private async reserveQuota(
    principal: AiPrincipal,
    workspaceId: string,
    requestId: string,
    maxOutputTokens: number,
  ): Promise<string | null> {
    if (this.config.billing.enforcement !== 'on') {
      return null;
    }
    const decision = await this.entitlements.resolve(principal.tenantId, 'ai.period_tokens');
    if (decision.code === 'entitlement_unavailable') {
      throw new QuotaUnavailableError();
    }
    if (decision.limit === null || decision.limit === undefined) {
      return null;
    }
    try {
      const now = new Date();
      const period = await this.quota.currentPeriod(principal.tenantId, principal.scopeUserId, now);
      const reserved = await this.quota.reserve({
        tenantId: principal.tenantId,
        workspaceId,
        userId: principal.scopeUserId,
        requestId,
        limit: BigInt(Math.max(0, Math.floor(decision.limit))),
        periodStart: period.start,
        periodEnd: period.end,
        quantity: BigInt(maxOutputTokens),
      });
      return reserved.reservationId;
    } catch (error) {
      if (error instanceof QuotaExceededError) {
        try {
          await this.audit.recordDetached({
            action: 'ai.quota.denied',
            outcome: 'denied',
            actorType: principal.actorType === 'user' ? 'user' : 'system',
            actorId: principal.actorType === 'user' ? principal.actorId : null,
            tenantId: principal.tenantId,
            workspaceId,
            reason: 'quota_exceeded',
            requestId,
          });
        } catch {
          // Auditing must not change the refusal.
        }
      }
      throw error;
    }
  }

  private async proceed(
    params: {
      readonly principal: AiPrincipal;
      readonly workspaceId: string;
      readonly request: AiChatCompletionRequest;
      readonly requestId: string;
    },
    policy: AiResolvedPolicy,
    maxOutputTokens: number,
  ): Promise<AiChatCompletionResponse> {
    const { principal, request, requestId } = params;
    // 3. Budget reservation under a per-workspace lock. Refusal is `AI_BUDGET_EXHAUSTED`.
    const estimate = estimateReservation(policy.model.price, {
      promptTokensEstimate: estimatePromptTokens(request.messages),
      maxOutputTokens,
    });
    const reservation = await this.usage.reserve({
      scope: { tenantId: principal.tenantId, workspaceId: params.workspaceId },
      principalUserId: principal.scopeUserId,
      requestId,
      period: periodOf(new Date(), policy.budgetPeriod),
      estimate,
      budgetLimitMinor: policy.budgetLimitMinor,
      budgetCurrency: policy.budgetCurrency,
    });

    if (!this.gateway.configured) {
      // Fail closed, and release the reservation: no provider was contacted, so nothing was spent.
      await this.failAndRelease(principal, params.workspaceId, policy, reservation, requestId, {
        status: 'refused',
        errorCode: 'gateway_not_configured',
      });
      throw aiGatewayUnavailable('gateway_not_configured');
    }

    // 4. The one call that costs money.
    let gatewayResult: AiGatewayResult;
    try {
      gatewayResult = await this.gateway.complete({
        upstreamModel: policy.model.upstreamModel,
        messages: request.messages,
        maxOutputTokens,
        temperature: request.temperature,
      });
    } catch (error) {
      await this.failAndRelease(principal, params.workspaceId, policy, reservation, requestId, {
        status: error instanceof TimeoutLike ? 'timeout' : 'provider_error',
        errorCode: errorCodeOf(error),
      });
      throw error;
    }

    // 5. Settle: cost from the effective price, `null` when either side is unknown.
    const cost = computeCost(policy.model.price, {
      promptTokens: gatewayResult.promptTokens,
      completionTokens: gatewayResult.completionTokens,
    });
    const event = await this.usage.settle({
      scope: { tenantId: principal.tenantId, workspaceId: params.workspaceId },
      principalUserId: principal.scopeUserId,
      reservation,
      settlement: {
        requestId,
        modelAlias: policy.model.alias,
        providerType: policy.model.providerType,
        upstreamModel: policy.model.upstreamModel,
        status: 'success',
        actorType: principal.actorType,
        actorId: principal.actorId,
        promptTokens: gatewayResult.promptTokens,
        completionTokens: gatewayResult.completionTokens,
        totalTokens: gatewayResult.totalTokens,
        latencyMs: gatewayResult.latencyMs,
        errorCode: null,
        costMinor: cost === null ? null : cost.amountMinor,
        costCurrency: cost === null ? null : cost.currency,
        priceId: policy.model.price?.priceId ?? null,
      },
    });

    return {
      id: event.id,
      model: policy.model.alias,
      providerType: policy.model.providerType,
      upstreamModel: policy.model.upstreamModel,
      content: gatewayResult.content,
      finishReason: gatewayResult.finishReason,
      usage: {
        promptTokens: gatewayResult.promptTokens,
        completionTokens: gatewayResult.completionTokens,
        totalTokens: gatewayResult.totalTokens,
      },
      cost:
        cost === null
          ? null
          : {
              amountMinor: cost.amountMinor,
              currency: cost.currency,
              minorUnitsPerMajor: cost.minorUnitsPerMajor,
              source: cost.source,
            },
      latencyMs: gatewayResult.latencyMs,
    };
  }

  /**
   * The smallest of: what the caller asked for, what the policy allows, what the catalogue allows, and
   * what the deployment allows. A caller can lower the ceiling but never raise it.
   */
  private effectiveMaxOutputTokens(policy: AiResolvedPolicy, requested: number | null): number {
    const candidates = [
      requested ?? policy.maxOutputTokens,
      policy.maxOutputTokens,
      this.config.ai.maxOutputTokens,
    ];
    return Math.max(1, Math.min(...candidates));
  }

  /** Records an outcome that happened after a reservation, then releases it. */
  private async failAndRelease(
    principal: AiPrincipal,
    workspaceId: string,
    policy: AiResolvedPolicy,
    reservation: AiReservation,
    requestId: string,
    outcome: {
      readonly status: 'provider_error' | 'timeout' | 'refused';
      readonly errorCode: string;
    },
  ): Promise<void> {
    // A ledger failure must not mask the original refusal, but it must not be silent either: the caller
    // already receives a typed error, and this path only records it.
    try {
      await this.usage.release({
        scope: { tenantId: principal.tenantId, workspaceId },
        principalUserId: principal.scopeUserId,
        reservation,
        settlement: {
          requestId,
          modelAlias: policy.model.alias,
          providerType: policy.model.providerType,
          upstreamModel: policy.model.upstreamModel,
          status: outcome.status,
          actorType: principal.actorType,
          actorId: principal.actorId,
          promptTokens: null,
          completionTokens: null,
          totalTokens: null,
          latencyMs: null,
          errorCode: outcome.errorCode,
          costMinor: null,
          costCurrency: null,
          priceId: null,
        },
      });
    } catch {
      // Swallowed deliberately: the request is already failing, and replacing a provider refusal with a
      // ledger error would hide the cause the caller needs.
    }
  }
}

/** Marker for a timeout travelling as a platform refusal. */
class TimeoutLike extends Error {}

/** Extracts the stable error code from a platform exception. Never a provider body. */
function errorCodeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const getResponse = (error as { getResponse?: () => unknown }).getResponse;
    if (typeof getResponse === 'function') {
      const payload = getResponse.call(error);
      if (typeof payload === 'object' && payload !== null) {
        const details = (payload as { details?: unknown }).details;
        if (Array.isArray(details) && details.length > 0) {
          const first = details[0];
          if (typeof first === 'object' && first !== null) {
            const message = (first as { message?: unknown }).message;
            if (typeof message === 'string') {
              return message.slice(0, 64);
            }
          }
        }
        const code = (payload as { code?: unknown }).code;
        if (typeof code === 'string') {
          return code;
        }
      }
    }
  }
  return error instanceof TimeoutLike ? 'gateway_timeout' : 'gateway_failure';
}

/** Exported so the controller can generate a request id without importing node crypto itself. */
export function newAiRequestId(): string {
  return randomUUID();
}
