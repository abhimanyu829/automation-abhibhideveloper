import {
  BadRequestException,
  Controller,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { readClientIp } from '../../auth/request-context';
import { WebhookService } from './webhook.service';

/**
 * `POST /billing/webhooks/razorpay`.
 *
 * Unauthenticated by design: the HMAC signature over the raw body is the credential. No `AuthGuard`,
 * no CSRF. `bootstrap.ts` mounts `express.raw` on this path, so `request.body` is a Buffer.
 */
@ApiTags('billing')
@Controller('billing/webhooks')
export class WebhookController {
  constructor(@Inject(WebhookService) private readonly webhooks: WebhookService) {}

  @Post('razorpay')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Receive a signed Razorpay webhook' })
  async receive(@Req() request: Request): Promise<{ received: true }> {
    const body: unknown = request.body;
    if (!Buffer.isBuffer(body)) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Webhook body must be sent as raw bytes',
      });
    }
    await this.webhooks.handle(body, request.headers, readClientIp(request));
    return { received: true };
  }
}
