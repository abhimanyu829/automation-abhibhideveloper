/**
 * Shared API contracts for the SaaS platform.
 *
 * These schemas are the single source of truth for request/response shapes that
 * cross the HTTP boundary. Both the NestJS API and the Next.js web app parse
 * payloads with them, so a drift in either side fails fast instead of silently
 * rendering an unexpected shape.
 *
 * Rules:
 *  - No secrets, no infrastructure hostnames, no credentials in any response schema.
 *  - No business/tenant logic here; this package must stay dependency-light.
 */

import { z } from 'zod';

/** Version prefix applied to every public API route. */
export const API_V1_PREFIX = '/api/v1' as const;

/** Header used to correlate a client request with server logs. */
export const REQUEST_ID_HEADER = 'x-request-id' as const;

/** Maximum accepted length of an inbound request id before it is replaced. */
export const REQUEST_ID_MAX_LENGTH = 128 as const;

/** Pattern an inbound request id must satisfy to be trusted for correlation. */
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * Stable machine-readable error codes. Clients must branch on `code`, never on
 * the human-readable `message`, which may change wording at any time.
 */
export const API_ERROR_CODES = [
  'VALIDATION_ERROR',
  'NOT_FOUND',
  'METHOD_NOT_ALLOWED',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
  'DEPENDENCY_UNAVAILABLE',
  'SERVICE_UNAVAILABLE',
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export const apiErrorDetailSchema = z.object({
  /** Location of the problem, e.g. `email` or `dependencies.0`. */
  path: z.string().min(1).max(256),
  /** Safe, human-readable explanation. Must never contain secret material. */
  message: z.string().min(1).max(512),
});

export const apiErrorSchema = z.object({
  code: z.enum(API_ERROR_CODES),
  message: z.string().min(1).max(512),
  requestId: z.string().min(1).max(REQUEST_ID_MAX_LENGTH).nullable(),
  details: z.array(apiErrorDetailSchema).max(50).optional(),
});

export const apiErrorEnvelopeSchema = z.object({
  error: apiErrorSchema,
});

export type ApiError = z.infer<typeof apiErrorSchema>;
export type ApiErrorDetail = z.infer<typeof apiErrorDetailSchema>;
export type ApiErrorEnvelope = z.infer<typeof apiErrorEnvelopeSchema>;

export const RUNTIME_ENVIRONMENTS = ['development', 'test', 'staging', 'production'] as const;
export type RuntimeEnvironment = (typeof RUNTIME_ENVIRONMENTS)[number];

export const DEPENDENCY_NAMES = ['database', 'redis', 'storage'] as const;
export type DependencyName = (typeof DEPENDENCY_NAMES)[number];

export const dependencyStatusSchema = z.object({
  name: z.enum(DEPENDENCY_NAMES),
  status: z.enum(['ok', 'error']),
  /** Round-trip latency of the dependency probe, in milliseconds. */
  latencyMs: z.number().int().nonnegative().nullable(),
  /** Sanitized reason. Never contains hosts, ports, credentials, or driver output. */
  message: z.string().min(1).max(256).nullable(),
});

export type DependencyStatus = z.infer<typeof dependencyStatusSchema>;

/** Liveness payload: process is running. Never depends on downstream services. */
export const livenessResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.string().min(1).max(64),
  version: z.string().min(1).max(64),
  environment: z.enum(RUNTIME_ENVIRONMENTS),
  uptimeSeconds: z.number().nonnegative(),
  timestamp: z.string().datetime(),
});

export type LivenessResponse = z.infer<typeof livenessResponseSchema>;

/** Readiness payload: this instance can serve its intended workload. */
export const readinessResponseSchema = z.object({
  status: z.enum(['ready', 'not_ready']),
  service: z.string().min(1).max(64),
  version: z.string().min(1).max(64),
  environment: z.enum(RUNTIME_ENVIRONMENTS),
  uptimeSeconds: z.number().nonnegative(),
  timestamp: z.string().datetime(),
  dependencies: z.array(dependencyStatusSchema).max(20),
});

export type ReadinessResponse = z.infer<typeof readinessResponseSchema>;

/**
 * Sanitized diagnostics payload. Intentionally excludes connection strings,
 * hostnames, ports, credentials, and any raw driver error text.
 */
export const diagnosticsResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.string().min(1).max(64),
  version: z.string().min(1).max(64),
  environment: z.enum(RUNTIME_ENVIRONMENTS),
  nodeVersion: z.string().min(1).max(32),
  uptimeSeconds: z.number().nonnegative(),
  timestamp: z.string().datetime(),
  config: z.object({
    apiPort: z.number().int().positive(),
    logLevel: z.string().min(1).max(16),
    databaseTls: z.boolean(),
    databasePoolMax: z.number().int().positive(),
    redisKeyPrefixPresent: z.boolean(),
    storageForcePathStyle: z.boolean(),
    storageBucketConfigured: z.boolean(),
    bodyLimitBytes: z.number().int().positive(),
    requestTimeoutMs: z.number().int().positive(),
    allowedOriginCount: z.number().int().nonnegative(),
  }),
  dependencies: z.array(dependencyStatusSchema).max(20),
  /**
   * Coarse in-process request metrics. Only bounded-cardinality labels are
   * reported: route patterns, never raw paths containing ids.
   */
  metrics: z.object({
    httpRequestsTotal: z.number().int().nonnegative(),
    httpRequestsClientError: z.number().int().nonnegative(),
    httpRequestsServerError: z.number().int().nonnegative(),
    httpRequestSlowestRouteMs: z.number().nonnegative().nullable(),
    httpRequestsByRoute: z
      .array(z.object({ route: z.string().max(128), count: z.number().int().nonnegative() }))
      .max(20),
  }),
});

export type DiagnosticsResponse = z.infer<typeof diagnosticsResponseSchema>;

/**
 * Aggregate platform state consumed by the browser. Deliberately coarse: the
 * public web surface reports reachability, never dependency-level topology.
 */
export const platformStatusSchema = z.object({
  /** `operational` = API reachable and all required dependencies ready. */
  state: z.enum(['operational', 'degraded', 'unreachable']),
  /** Number of required dependencies reporting `ok`. No names, no details. */
  healthyDependencies: z.number().int().nonnegative(),
  totalDependencies: z.number().int().nonnegative(),
  checkedAt: z.string().datetime(),
  apiVersion: z.string().max(64).nullable(),
});

export type PlatformStatus = z.infer<typeof platformStatusSchema>;
