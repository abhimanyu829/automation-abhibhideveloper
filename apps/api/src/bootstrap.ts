import 'reflect-metadata';
import type { Server } from 'node:http';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import type { DynamicModule, INestApplication, Type } from '@nestjs/common';
import type { DestinationStream, Logger } from 'pino';
import { API_V1_PREFIX, REQUEST_ID_HEADER } from '@saas/contracts';
import type { AppConfig, EnvSource } from './config/parse-env';
import { parseEnvironment } from './config/parse-env';
import { AppModule } from './app.module';
import { resolveActivepiecesConfig } from './integrations/activepieces/activepieces.module';
import { createLogger } from './common/logging/create-logger';
import { NestPinoLogger } from './common/logging/nest-logger';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { HttpMetricsInterceptor } from './observability/http-metrics.interceptor';
import type { InMemoryMetricSink } from './observability/metrics';
import { createObservabilityService } from './observability/observability.module';
import { requestIdMiddleware } from './common/middleware/request-id.middleware';
import { createRequestLoggingMiddleware } from './common/middleware/request-logging.middleware';
import { createSecurityHeadersMiddleware } from './common/middleware/security-headers.middleware';
import { createBodyParserErrorHandler } from './common/middleware/body-parser-error-handler';
import { CSRF_HEADER_NAME } from './auth/csrf';
import { TENANT_ID_HEADER, WORKSPACE_ID_HEADER } from './authorization/selectors';
import { StorageService } from './storage/storage.service';
import { AlertService } from './observability/alert.service';

/** API route prefix without the leading slash, as Nest's setGlobalPrefix expects. */
const GLOBAL_PREFIX = API_V1_PREFIX.replace(/^\//, '');

export interface CreateApplicationOptions {
  readonly env: EnvSource;
  readonly loggerDestination?: DestinationStream;
  readonly prettyLogs?: boolean;
  /**
   * Feature modules to mount on top of the standard root module.
   *
   * A test-only seam, and deliberately nothing more: the Phase 4 identity module is wired
   * into `AppModule` by the release that ships it, and until that lands its integration
   * tests still have to exercise the *real* bootstrap (global prefix, exception filter,
   * security headers, cookie handling) rather than a hand-built replica that could drift.
   * Production never passes this: `startApplication` has no way to reach it.
   */
  readonly extraModules?: readonly Type<unknown>[] | undefined;
}

/** The root module to hand to Nest, optionally with feature modules appended. */
function rootModule(
  base: DynamicModule,
  extra: readonly Type<unknown>[] | undefined,
): DynamicModule {
  if (extra === undefined || extra.length === 0) {
    return base;
  }
  // The root module's identity is its `module` class, and Nest keys per-class metadata off
  // it. A wrapper class keeps the augmented graph separate from the production one instead
  // of mutating a module definition that other code may already hold.
  class ExtendedRootModule {}
  return { ...base, module: ExtendedRootModule, imports: [...(base.imports ?? []), ...extra] };
}

export interface CreatedApplication {
  readonly app: INestApplication;
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly server: Server;
  readonly metrics: InMemoryMetricSink;
  readonly openApiDocument: OpenAPIObject | null;
}

/**
 * Builds and initializes the HTTP application without binding a port.
 *
 * Split from `startApplication` so integration tests can drive the exact same
 * wiring through supertest, and so configuration failures happen before any
 * socket is opened.
 *
 * @throws {ConfigurationError} when the environment is invalid. Nothing is
 * started in that case.
 */
export async function createApplication(
  options: CreateApplicationOptions,
): Promise<CreatedApplication> {
  // Configuration is validated before any module, connection, or listener exists.
  const config = parseEnvironment(options.env);

  const logger = createLogger({
    config,
    ...(options.loggerDestination === undefined ? {} : { destination: options.loggerDestination }),
    ...(options.prettyLogs === undefined ? {} : { pretty: options.prettyLogs }),
  });

  const { service: observability, sink: metrics } = createObservabilityService(config);

  const app = await NestFactory.create(
    rootModule(
      AppModule.register(config, logger, observability, resolveActivepiecesConfig(options.env)),
      options.extraModules,
    ),
    {
      logger: new NestPinoLogger(logger),
      // Body parsing is registered manually so the limit comes from validated config.
      bodyParser: false,
    },
  );

  const expressInstance = app.getHttpAdapter().getInstance() as Express;
  expressInstance.disable('x-powered-by');

  if (config.http.trustProxy) {
    // Trust exactly one proxy hop (the platform ingress). Trusting more would
    // allow a client to spoof X-Forwarded-For through the ingress.
    expressInstance.set('trust proxy', 1);
  }

  // Order is deliberate: correlation and hardening first, so even a rejected
  // oversized body carries a request id and security headers.
  app.use(requestIdMiddleware);
  // Registered before routing so every response is logged, including 4xx/5xx
  // produced by the body parser or the exception filter.
  app.use(createRequestLoggingMiddleware(logger));
  app.use(
    createSecurityHeadersMiddleware({
      enableHsts:
        config.api.publicBaseUrl !== null && config.api.publicBaseUrl.startsWith('https://'),
    }),
  );
  // Phase 8: the payment-provider webhook signature is an HMAC over the exact bytes the provider
  // sent, so the body must reach the controller unparsed as a Buffer. body-parser marks a request it
  // has read, so the JSON parser registered next skips this route. Mounted on one path only, and
  // before `express.json`, with a fixed 256 KiB ceiling; oversize yields a 413 that the body-parser
  // error handler below renders in the standard envelope.
  app.use(
    `${API_V1_PREFIX}/billing/webhooks/razorpay`,
    express.raw({ type: () => true, limit: 262144 }),
  );
  app.use(express.json({ limit: config.http.bodyLimit, type: ['application/json'] }));
  // Phase 6: a template package arrives as a ZIP, so it is read raw and bounded *before* the JSON
  // parser sees it. The limit is the template ceiling rather than the document ceiling, and the parser
  // is mounted on the one route that needs it — everything else keeps the application limit.
  app.use(
    `${API_V1_PREFIX}/admin/templates/:templateId/versions`,
    express.raw({
      type: ['application/zip', 'application/octet-stream'],
      limit: config.templates.maxPackageBytes,
    }),
  );
  app.use(createBodyParserErrorHandler(logger));

  // The allowlist is passed as a static array (not a callback): the `cors`
  // middleware short-circuits to `next()` when a callback returns a falsy origin,
  // which turns a rejected preflight into a confusing 404. With an array, a
  // disallowed origin simply receives no Access-Control-Allow-Origin header while
  // the request itself is processed normally.
  // The `cors` package sets Access-Control-Allow-Credentials unconditionally when `credentials` is
  // true, even for an origin it did not approve. Registered before enableCors so it wraps the CORS
  // response: just before headers are flushed, drop the credentials grant if no origin was granted.
  app.use((_req: Request, res: Response, next: NextFunction) => {
    const originalWriteHead = res.writeHead as (...args: unknown[]) => Response;
    res.writeHead = function patchedWriteHead(this: Response, ...args: unknown[]): Response {
      if (!this.hasHeader('Access-Control-Allow-Origin')) {
        this.removeHeader('Access-Control-Allow-Credentials');
      }
      return originalWriteHead.apply(this, args);
    } as typeof res.writeHead;
    next();
  });
  app.enableCors({
    origin: [...config.api.allowedOrigins],
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    // An allowlist, not a relaxation: adding a header here only says the browser may
    // *offer* it. Every one of these is still validated on the request — the CSRF header
    // against the session-bound cookie, the tenant and workspace headers against current
    // membership. Without them a cross-origin browser cannot pass preflight at all, so no
    // state-changing request and no tenant-scoped request is even attempted.
    allowedHeaders: [
      'content-type',
      'authorization',
      REQUEST_ID_HEADER,
      CSRF_HEADER_NAME,
      TENANT_ID_HEADER,
      WORKSPACE_ID_HEADER,
    ],
    exposedHeaders: [REQUEST_ID_HEADER],
    maxAge: 600,
    optionsSuccessStatus: 204,
  });

  app.setGlobalPrefix(GLOBAL_PREFIX);
  app.useGlobalFilters(new AllExceptionsFilter(logger));
  app.useGlobalInterceptors(new HttpMetricsInterceptor(metrics, app.get(AlertService)));

  // Documentation routes must be registered BEFORE `init()`: Nest installs its
  // own unmatched-request handling during init, and anything mounted after it is
  // unreachable.
  let openApiDocument: OpenAPIObject | null = null;
  if (config.enableApiDocs) {
    const documentConfig = new DocumentBuilder()
      .setTitle('SaaS Platform API')
      .setDescription(
        'Phase 1 infrastructure surface only: health and readiness. Customer identity, tenants, workspaces, workflow integration, billing, and AI governance are implemented in later phases.',
      )
      .setVersion(config.version)
      .addServer(config.api.publicBaseUrl ?? `http://127.0.0.1:${config.api.port}`)
      .build();

    openApiDocument = SwaggerModule.createDocument(app, documentConfig);
    SwaggerModule.setup(`${GLOBAL_PREFIX}/docs`, app, openApiDocument, {
      jsonDocumentUrl: `${GLOBAL_PREFIX}/docs-json`,
    });
    logger.info({ documentationPath: `${API_V1_PREFIX}/docs` }, 'OpenAPI documentation enabled');
  }

  await app.init();

  // Development/test convenience: create the private bucket when it is missing.
  // Configuration validation refuses STORAGE_AUTO_CREATE_BUCKET outside
  // development/test, because production buckets are provisioned by
  // infrastructure-as-code, never by the application at runtime.
  if (config.storage.autoCreateBucket) {
    // StorageService logs the outcome (created vs already present) itself.
    await app.get(StorageService).ensureBucketExists();
  }

  return {
    app,
    config,
    logger,
    server: app.getHttpServer() as Server,
    metrics,
    openApiDocument,
  };
}

/**
 * Binds the port and applies HTTP server timeouts.
 *
 * `requestTimeout` bounds how long a client may hold a request open (slowloris
 * resistance); `headersTimeout` must exceed it so headers are not cut off first.
 */
export async function startApplication(
  created: CreatedApplication,
): Promise<{ readonly url: string }> {
  const { config, logger, server } = created;
  await created.app.listen(config.api.port, '0.0.0.0');

  server.requestTimeout = config.http.requestTimeoutMs;
  server.headersTimeout = Math.min(config.http.requestTimeoutMs + 5_000, 65_000);
  server.keepAliveTimeout = 5_000;

  logger.info(
    {
      port: config.api.port,
      environment: config.environment,
      allowedOriginCount: config.api.allowedOrigins.length,
      bodyLimitBytes: config.http.bodyLimitBytes,
      requestTimeoutMs: config.http.requestTimeoutMs,
    },
    'API listening',
  );

  return { url: `http://127.0.0.1:${config.api.port}` };
}

/**
 * Installs SIGTERM/SIGINT handlers that drain in-flight work.
 *
 * `app.close()` triggers `onModuleDestroy` on every provider, which closes the
 * PostgreSQL pool, the Redis connection, and the S3 client. A hard deadline
 * prevents a wedged dependency from blocking deploys forever.
 */
export function installShutdownHandlers(
  created: CreatedApplication,
  options: { readonly timeoutMs?: number } = {},
): void {
  const timeoutMs = options.timeoutMs ?? 10_000;
  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    created.logger.info({ signal }, 'Shutdown signal received');
    const deadline = setTimeout(() => {
      created.logger.error({ signal, timeoutMs }, 'Shutdown deadline exceeded; forcing exit');
      process.exit(1);
    }, timeoutMs);
    deadline.unref();

    try {
      await created.app.close();
      created.logger.info({ signal }, 'Shutdown complete');
    } catch (error) {
      created.logger.error(
        {
          signal,
          err: error instanceof Error ? { name: error.name, message: error.message } : error,
        },
        'Error during shutdown',
      );
    } finally {
      clearTimeout(deadline);
    }
  };

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void shutdown(signal).then(() => {
        process.exit(0);
      });
    });
  }
}
