import { Controller, Get, Inject, NotFoundException, Query, Res } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import type {
  DependencyName,
  DiagnosticsResponse,
  LivenessResponse,
  ReadinessResponse,
} from '@saas/contracts';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/parse-env';
import { AlertService } from '../observability/alert.service';
import { HealthService } from './health.service';
import { parseReadinessQuery } from './readiness-query';

/**
 * Operational endpoints.
 *
 * These are the only HTTP endpoints Phase 1 exposes. There is deliberately no
 * application functionality here: customer identity, workspaces, workflows, and
 * billing arrive in later phases.
 */
@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(
    @Inject(HealthService) private readonly health: HealthService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AlertService) private readonly alerts: AlertService,
  ) {}

  @Get('live')
  @ApiOperation({
    summary: 'Liveness probe',
    description:
      'Reports that the process is running. Never checks downstream dependencies, so a dependency outage cannot trigger a restart loop.',
  })
  @ApiOkResponse({ description: 'Process is alive' })
  live(): LivenessResponse {
    return this.health.liveness();
  }

  @Get('ready')
  @ApiOperation({
    summary: 'Readiness probe',
    description:
      'Probes required dependencies with bounded timeouts. Returns 503 when any probed dependency is not usable.',
  })
  @ApiQuery({
    name: 'deps',
    required: false,
    description: 'Comma-separated subset of: database, redis, storage',
  })
  @ApiOkResponse({ description: 'Instance can serve its intended workload' })
  @ApiResponse({ status: 503, description: 'At least one required dependency is unavailable' })
  @ApiResponse({ status: 400, description: 'Unknown dependency filter supplied' })
  async ready(
    @Query() query: Record<string, unknown>,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ReadinessResponse> {
    const selected: readonly DependencyName[] = parseReadinessQuery(query);
    const result = await this.health.readiness(selected);
    response.status(result.httpStatus);
    this.raiseReadinessAlerts(result.response.dependencies, response);
    return result.response;
  }

  @Get('diagnostics')
  @ApiOperation({
    summary: 'Sanitized diagnostics (local/staging only)',
    description:
      'Returns configuration shape and dependency state without exposing hosts, credentials, or driver output. Disabled unless ENABLE_DIAGNOSTICS=true, and rejected in production by configuration validation.',
  })
  @ApiOkResponse({ description: 'Sanitized platform diagnostics' })
  @ApiResponse({ status: 404, description: 'Diagnostics are disabled' })
  async diagnostics(): Promise<DiagnosticsResponse> {
    if (!this.config.enableDiagnostics) {
      // Returning 404 (rather than 403) avoids advertising the endpoint.
      throw new NotFoundException('Resource not found');
    }
    return this.health.diagnostics();
  }

  /**
   * Fire-and-forget: `AlertService.raise` never throws, and readiness must not wait on a webhook.
   * The pool check runs on every readiness call, including when only some dependencies are probed.
   */
  private raiseReadinessAlerts(
    dependencies: ReadinessResponse['dependencies'],
    response: Response,
  ): void {
    const header = response.getHeader('x-request-id');
    const correlationId = typeof header === 'string' ? header : undefined;
    for (const dependency of dependencies) {
      if (dependency.status !== 'ok') {
        void this.alerts.raise({
          code: 'DEPENDENCY_DOWN',
          severity: 'critical',
          component: dependency.name,
          correlationId,
        });
      }
    }
    if (this.health.poolStats().waiting > 0) {
      void this.alerts.raise({
        code: 'DB_POOL_SATURATED',
        severity: 'warning',
        component: 'database',
        correlationId,
      });
    }
  }
}
