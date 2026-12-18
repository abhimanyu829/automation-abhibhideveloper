import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import {
  aiChatCompletionHttpRequestSchema,
  aiChatCompletionResponseSchema,
  aiUsageListResponseSchema,
  aiWorkspaceAccessResponseSchema,
  type AiChatCompletionHttpRequest,
  type AiChatCompletionResponse,
  type AiUsageListResponse,
  type AiWorkspaceAccessResponse,
} from '@saas/contracts';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe';
import { AiPolicyResolver } from './ai-policy.service';
import { AiPrincipalGuard, readAiPrincipal, type AiPrincipal } from './ai-principal.guard';
import { AiRuntimeService, newAiRequestId } from './ai-runtime.service';
import { AiUsageService } from './ai-usage.service';
import { aiAccessDisabled, aiKeyInvalid } from './ai.errors';

/**
 * The AI request surface.
 *
 * One completion endpoint, because one endpoint is what the product needs. There is no pass-through of
 * arbitrary provider routes: a caller cannot reach `/v1/models`, `/v1/files`, or a provider's native API
 * through this service, which is the difference between a gateway and an open proxy.
 *
 * Why no `CsrfGuard` here: a CSRF token protects *cookie* authentication from being driven by a foreign
 * page. A machine caller presents a bearer-style key, which no foreign page can read. The session path is
 * a `POST` of `application/json`, which a cross-origin page cannot send without a CORS preflight this
 * API does not answer. Adding a CSRF check to the key path would make machine callers impossible; adding
 * it only to the session path would create two authentication dialects in one route.
 */
@ApiTags('ai')
@Controller('ai')
export class AiRuntimeController {
  constructor(
    @Inject(AiRuntimeService) private readonly runtime: AiRuntimeService,
    @Inject(AiUsageService) private readonly usage: AiUsageService,
    @Inject(AiPolicyResolver) private readonly policies: AiPolicyResolver,
  ) {}

  /**
   * One chat completion.
   *
   * `X-Idempotency-Key` makes a retry safe: the value becomes the ledger request id, and a second
   * settlement for that id returns the stored event instead of charging twice. An unusable value is
   * ignored rather than trusted — the ledger's check constraint enforces the same shape.
   */
  @Post('chat/completions')
  @UseGuards(AiPrincipalGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Run one chat completion through the platform AI gateway' })
  async complete(
    @Req() request: Request,
    @Body(new ZodValidationPipe(aiChatCompletionHttpRequestSchema, 'body'))
    body: AiChatCompletionHttpRequest,
  ): Promise<AiChatCompletionResponse> {
    const principal = requirePrincipal(request);
    const workspaceId = this.workspaceFor(principal, body.workspaceId);
    await this.policies.assertWorkspaceAccess({
      actorType: principal.actorType,
      scopeUserId: principal.scopeUserId,
      tenantId: principal.tenantId,
      workspaceId,
    });

    const requestId = idempotencyKeyOf(request) ?? newAiRequestId();
    return aiChatCompletionResponseSchema.parse(
      await this.runtime.complete({ principal, workspaceId, request: body, requestId }),
    );
  }

  /** What this workspace may do, so a UI can explain a refusal before it happens. */
  @Get('access')
  @UseGuards(AiPrincipalGuard)
  @ApiOperation({ summary: 'Read the workspace AI policy as the caller may see it' })
  async access(
    @Req() request: Request,
    @Query('workspaceId') workspaceIdQuery: string | undefined,
  ): Promise<AiWorkspaceAccessResponse> {
    const principal = requirePrincipal(request);
    const workspaceId = this.workspaceFor(principal, workspaceIdQuery);
    const policy = await this.policies.accessForCaller(principal, workspaceId);
    return aiWorkspaceAccessResponseSchema.parse(policy);
  }

  /** Recent usage and current period consumption for one workspace. */
  @Get('usage')
  @UseGuards(AiPrincipalGuard)
  @ApiOperation({ summary: 'Read recent AI usage and current period consumption' })
  async usageList(
    @Req() request: Request,
    @Query('workspaceId') workspaceIdQuery: string | undefined,
  ): Promise<AiUsageListResponse> {
    const principal = requirePrincipal(request);
    const workspaceId = this.workspaceFor(principal, workspaceIdQuery);
    const policy = await this.policies.accessForCaller(principal, workspaceId);
    const summary = await this.usage.summary({
      scope: { tenantId: principal.tenantId, workspaceId },
      principalUserId: principal.scopeUserId,
      limit: 50,
      budgetPeriod: policy.budgetPeriod,
      budgetLimitMinor: policy.budgetLimitMinor,
      budgetCurrency: policy.budgetCurrency,
    });
    return aiUsageListResponseSchema.parse(summary);
  }

  /**
   * A service key's workspace is its own binding and cannot be overridden. A session caller names one,
   * and `assertWorkspaceAccess` verifies membership before anything is read or spent.
   *
   * A key that *names* a different workspace than its binding is refused rather than silently ignored:
   * the binding would win either way and nothing would leak, but a caller that thinks it is reading
   * workspace B while it is reading workspace A has a bug it should be told about.
   */
  private workspaceFor(principal: AiPrincipal, selected: string | undefined): string {
    if (principal.workspaceId !== null) {
      if (
        selected !== undefined &&
        selected.trim() !== '' &&
        selected.trim() !== principal.workspaceId
      ) {
        throw aiAccessDisabled('key_workspace_mismatch');
      }
      return principal.workspaceId;
    }
    if (selected === undefined || selected.trim() === '') {
      throw aiAccessDisabled('workspace_required');
    }
    return selected;
  }
}

function requirePrincipal(request: Request): AiPrincipal {
  const principal = readAiPrincipal(request);
  if (principal === null) {
    // The guard runs first; reaching this means the route was mounted without it.
    throw aiKeyInvalid('principal_missing');
  }
  return principal;
}

/** Reads and validates the idempotency header. An unusable value is ignored, not trusted. */
function idempotencyKeyOf(request: Request): string | null {
  const raw = request.header('x-idempotency-key');
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  return /^[A-Za-z0-9._:-]{8,128}$/u.test(trimmed) ? trimmed : null;
}
