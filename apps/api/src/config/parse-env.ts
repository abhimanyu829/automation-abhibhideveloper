/**
 * Typed configuration parsing and validation.
 *
 * Design notes (see docs/adr/0005-configuration-and-migration-tooling.md):
 *  - Validation is hand-rolled and dependency-free so that every message can be
 *    written to name the offending VARIABLE without ever echoing its VALUE.
 *    Configuration values routinely contain credentials; a validator that prints
 *    "invalid value for DATABASE_URL: postgres://user:pw@host" leaks secrets
 *    into logs and crash reports.
 *  - Parsing is a pure function of an environment record, so it is unit
 *    testable without touching `process.env`.
 *  - Every value is validated eagerly and ALL problems are reported at once.
 *    Failing fast on the first missing variable wastes engineer time.
 */

import { RUNTIME_ENVIRONMENTS, type RuntimeEnvironment } from '@saas/contracts';

export type EnvSource = Readonly<Record<string, string | undefined>>;

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface ConfigIssue {
  readonly variable: string;
  readonly message: string;
}

export interface AppConfig {
  readonly environment: RuntimeEnvironment;
  readonly serviceName: string;
  readonly version: string;
  readonly logLevel: LogLevel;
  readonly enableDiagnostics: boolean;
  readonly enableApiDocs: boolean;
  readonly api: {
    readonly port: number;
    readonly publicBaseUrl: string | null;
    readonly allowedOrigins: readonly string[];
  };
  readonly database: {
    readonly url: string;
    readonly poolMax: number;
    readonly connectTimeoutMs: number;
    readonly statementTimeoutMs: number;
    readonly ssl: boolean;
  };
  readonly redis: {
    readonly url: string;
    readonly keyPrefix: string;
    readonly connectTimeoutMs: number;
    readonly maxRetries: number;
  };
  readonly storage: {
    readonly endpoint: string;
    readonly region: string;
    readonly bucket: string;
    readonly accessKeyId: string;
    readonly secretAccessKey: string;
    readonly forcePathStyle: boolean;
    readonly maxObjectBytes: number;
    readonly signedUrlTtlSeconds: number;
    readonly autoCreateBucket: boolean;
  };
  readonly http: {
    readonly bodyLimit: string;
    readonly bodyLimitBytes: number;
    readonly requestTimeoutMs: number;
    readonly trustProxy: boolean;
  };
  /**
   * Phase 6 template-package limits.
   *
   * These bound what the upload endpoint will read and what the archive may declare. They are
   * configuration rather than constants so an operator can raise them deliberately, and the
   * relationship between the two byte budgets is validated at startup (see below).
   */
  readonly templates: {
    readonly maxPackageBytes: number;
    readonly maxUncompressedBytes: number;
    readonly maxEntries: number;
  };
  /**
   * Phase 7 AI gateway settings.
   *
   * No provider credential lives here: the gateway process holds those, and this API holds one
   * master key to reach it. When the base URL is absent the platform reports the gateway as
   * unconfigured instead of failing to start — a deployment without AI is a legitimate deployment.
   */
  readonly ai: {
    /** Internal LiteLLM base URL, e.g. `http://llm-gateway:4000`. `null` when not deployed. */
    readonly gatewayBaseUrl: string | null;
    /** The gateway master key. Never logged, never returned, never accepted from a caller. */
    readonly gatewayMasterKey: string | null;
    /** Abort timeout for one upstream call. */
    readonly requestTimeoutMs: number;
    /** Hard ceiling on `max_output_tokens`, whatever a policy or a caller asks for. */
    readonly maxOutputTokens: number;
  };
  /**
   * Phase 4 identity settings.
   *
   * `mfaEncryptionKey` protects TOTP seeds at rest with AES-256-GCM. It is required
   * everywhere, development included: a built-in default would be indistinguishable
   * from a real key and would end up protecting production seeds after a copy-paste.
   */
  readonly auth: {
    readonly sessionCookieName: string;
    readonly csrfCookieName: string;
    readonly sessionCookieSecure: boolean;
    readonly sessionIdleTimeoutMinutes: number;
    readonly sessionAbsoluteTimeoutHours: number;
    readonly mfaEncryptionKey: string;
    readonly mfaEncryptionKeyId: string;
    readonly totpIssuer: string;
    readonly emailLinkBaseUrl: string;
    readonly loginRateLimit: { readonly maxAttempts: number; readonly windowSeconds: number };
    readonly sensitiveRateLimit: { readonly maxAttempts: number; readonly windowSeconds: number };
    /**
     * How much invitation mail one administrator may cause.
     *
     * Separate from `sensitiveRateLimit` because the budgets defend different things: the
     * sensitive one guards a credential decision (5 attempts), while this one caps an
     * administrator who legitimately invites several colleagues but must not be able to
     * turn the tenant into a mail relay aimed at strangers.
     */
    readonly invitationRateLimit: { readonly maxAttempts: number; readonly windowSeconds: number };
  };
  /**
   * Phase 4 mail delivery.
   *
   * `disabled` is an honest state: the API reports that it could not send a message
   * instead of pretending one went out. Production-like environments must use `smtp`.
   */
  readonly mail: {
    readonly driver: 'disabled' | 'capture' | 'smtp';
    readonly fromAddress: string | null;
    readonly captureDir: string;
    readonly smtp: {
      readonly host: string | null;
      readonly port: number;
      readonly secure: boolean;
      readonly user: string | null;
      readonly password: string | null;
    };
  };
  /**
   * Subscriptions and payments.
   *
   * The three Razorpay credentials are all-or-none: a deployment without them reports billing as
   * unconfigured instead of failing to start. Values are never logged or returned.
   */
  readonly billing: {
    readonly razorpay: {
      readonly keyId: string;
      readonly keySecret: string;
      readonly webhookSecret: string;
    } | null;
    readonly enforcement: 'off' | 'on';
    readonly pastDueGraceDays: number;
    readonly providerTimeoutMs: number;
    readonly returnUrl: string | null;
  };
  /**
   * Operational alerting. webhookUrl is null when no destination exists, which the platform
   * reports honestly (ALERT_DESTINATION_UNCONFIGURED) instead of pretending delivery. The URL
   * is a credential-like value: never logged, never returned.
   */
  readonly alerts: {
    readonly webhookUrl: string | null;
    readonly cooldownSeconds: number;
  };
  readonly observability: {
    readonly otelEnabled: boolean;
    readonly otlpEndpoint: string | null;
    readonly traceSampleRatio: number;
  };
}

export class ConfigurationError extends Error {
  readonly issues: readonly ConfigIssue[];

  constructor(issues: readonly ConfigIssue[]) {
    super(formatConfigurationIssues(issues));
    this.name = 'ConfigurationError';
    this.issues = issues;
  }
}

/** Renders issues as a safe, actionable message. Never includes values. */
export function formatConfigurationIssues(issues: readonly ConfigIssue[]): string {
  const header = `Invalid configuration (${issues.length} problem${issues.length === 1 ? '' : 's'}):`;
  const body = issues.map((issue) => `  - ${issue.variable}: ${issue.message}`);
  const footer = 'Reference: .env.example and docs/development/environment-variables.md';
  return [header, ...body, footer].join('\n');
}

const BYTE_MULTIPLIERS: Record<string, number> = { b: 1, kb: 1024, mb: 1024 * 1024 };
const MAX_BODY_BYTES = 100 * 1024 * 1024;
const S3_BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const IPV4_LIKE_PATTERN = /^(\d{1,3}\.){3}\d{1,3}$/;
const KEY_PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,30}:$/;
const SERVICE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/;
const VERSION_PATTERN = /^[0-9A-Za-z.+_-]{1,63}$/;
const REGION_PATTERN = /^[a-z0-9][a-z0-9-]{1,31}$/;
const RESERVED_ADMIN_DB_ROLES = ['postgres', 'admin', 'root', 'superuser', 'rdsadmin'];

class IssueCollector {
  private readonly collected: ConfigIssue[] = [];

  add(variable: string, message: string): void {
    this.collected.push({ variable, message });
  }

  get issues(): readonly ConfigIssue[] {
    return this.collected;
  }

  get isEmpty(): boolean {
    return this.collected.length === 0;
  }
}

function rawValue(env: EnvSource, variable: string): string | undefined {
  const value = env[variable];
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

interface StringOptions {
  readonly required?: boolean;
  readonly defaultValue?: string;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: RegExp;
  readonly patternHint?: string;
  readonly allowedValues?: readonly string[];
}

function readString(
  env: EnvSource,
  collector: IssueCollector,
  variable: string,
  options: StringOptions = {},
): string | undefined {
  const value = rawValue(env, variable);
  if (value === undefined) {
    if (options.required === true) {
      collector.add(variable, 'is required but was not provided');
      return undefined;
    }
    return options.defaultValue;
  }
  if (options.minLength !== undefined && value.length < options.minLength) {
    collector.add(variable, `must be at least ${options.minLength} characters long`);
    return undefined;
  }
  if (options.maxLength !== undefined && value.length > options.maxLength) {
    collector.add(variable, `must be at most ${options.maxLength} characters long`);
    return undefined;
  }
  if (options.allowedValues !== undefined && !options.allowedValues.includes(value)) {
    collector.add(variable, `must be one of: ${options.allowedValues.join(', ')}`);
    return undefined;
  }
  if (options.pattern !== undefined && !options.pattern.test(value)) {
    collector.add(variable, `must match ${options.patternHint ?? options.pattern.source}`);
    return undefined;
  }
  return value;
}

interface IntegerOptions {
  readonly required?: boolean;
  readonly defaultValue?: number;
  readonly min?: number;
  readonly max?: number;
}

function readInteger(
  env: EnvSource,
  collector: IssueCollector,
  variable: string,
  options: IntegerOptions = {},
): number | undefined {
  const value = rawValue(env, variable);
  if (value === undefined) {
    if (options.required === true) {
      collector.add(variable, 'is required but was not provided');
      return undefined;
    }
    return options.defaultValue;
  }
  if (!/^-?\d+$/.test(value)) {
    collector.add(variable, 'must be a whole number (an integer)');
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed)) {
    collector.add(variable, 'must be a whole number within the safe integer range');
    return undefined;
  }
  if (options.min !== undefined && parsed < options.min) {
    collector.add(variable, `must be greater than or equal to ${options.min}`);
    return undefined;
  }
  if (options.max !== undefined && parsed > options.max) {
    collector.add(variable, `must be less than or equal to ${options.max}`);
    return undefined;
  }
  return parsed;
}

function readNumber(
  env: EnvSource,
  collector: IssueCollector,
  variable: string,
  options: { readonly defaultValue: number; readonly min: number; readonly max: number },
): number {
  const value = rawValue(env, variable);
  if (value === undefined) {
    return options.defaultValue;
  }
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed)) {
    collector.add(variable, 'must be a number');
    return options.defaultValue;
  }
  if (parsed < options.min || parsed > options.max) {
    collector.add(variable, `must be between ${options.min} and ${options.max}`);
    return options.defaultValue;
  }
  return parsed;
}

const TRUE_VALUES = new Set(['true', '1', 'yes', 'on']);
const FALSE_VALUES = new Set(['false', '0', 'no', 'off']);

function readBoolean(
  env: EnvSource,
  collector: IssueCollector,
  variable: string,
  options: { readonly defaultValue: boolean },
): boolean {
  const value = rawValue(env, variable);
  if (value === undefined) {
    return options.defaultValue;
  }
  const normalized = value.toLowerCase();
  if (TRUE_VALUES.has(normalized)) {
    return true;
  }
  if (FALSE_VALUES.has(normalized)) {
    return false;
  }
  collector.add(variable, 'must be a boolean (true or false)');
  return options.defaultValue;
}

interface UrlOptions {
  readonly required?: boolean;
  readonly defaultValue?: string;
  readonly allowedProtocols?: readonly string[];
  readonly allowCredentials?: boolean;
}

function readUrl(
  env: EnvSource,
  collector: IssueCollector,
  variable: string,
  options: UrlOptions = {},
): string | undefined {
  const value = rawValue(env, variable);
  if (value === undefined) {
    if (options.required === true) {
      collector.add(variable, 'is required but was not provided');
      return undefined;
    }
    return options.defaultValue;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    collector.add(variable, 'must be an absolute URL including a scheme');
    return undefined;
  }
  const protocol = parsed.protocol.replace(/:$/, '');
  if (options.allowedProtocols !== undefined && !options.allowedProtocols.includes(protocol)) {
    collector.add(variable, `must use one of the schemes: ${options.allowedProtocols.join(', ')}`);
    return undefined;
  }
  if (options.allowCredentials !== true && (parsed.username !== '' || parsed.password !== '')) {
    collector.add(variable, 'must not embed credentials in the URL');
    return undefined;
  }
  return value;
}

interface OriginListOptions {
  readonly required?: boolean;
  readonly defaultValue?: readonly string[];
  readonly allowWildcard?: boolean;
}

function readOriginList(
  env: EnvSource,
  collector: IssueCollector,
  variable: string,
  options: OriginListOptions = {},
): readonly string[] | undefined {
  const value = rawValue(env, variable);
  if (value === undefined) {
    if (options.required === true) {
      collector.add(variable, 'is required but was not provided');
      return undefined;
    }
    return options.defaultValue ?? [];
  }

  const origins: string[] = [];
  for (const part of value.split(',')) {
    const candidate = part.trim();
    if (candidate === '') {
      continue;
    }
    if (candidate === '*') {
      if (options.allowWildcard !== true) {
        collector.add(variable, 'must not contain a wildcard origin in this environment');
        return undefined;
      }
      origins.push('*');
      continue;
    }
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      collector.add(variable, 'must contain absolute origins such as https://app.example.com');
      return undefined;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      collector.add(variable, 'must contain http or https origins');
      return undefined;
    }
    if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
      collector.add(variable, 'must contain origins only (no path, query, or fragment)');
      return undefined;
    }
    if (parsed.username !== '' || parsed.password !== '') {
      collector.add(variable, 'must not contain credentials');
      return undefined;
    }
    origins.push(parsed.origin);
  }

  if (origins.length === 0) {
    collector.add(variable, 'must list at least one allowed origin');
    return undefined;
  }
  return origins;
}

function readByteSize(
  env: EnvSource,
  collector: IssueCollector,
  variable: string,
  defaultValue: string,
): { readonly text: string; readonly bytes: number } {
  const value = rawValue(env, variable) ?? defaultValue;
  const match = /^(\d{1,9})(b|kb|mb)$/i.exec(value);
  if (match === null) {
    collector.add(variable, 'must be a size such as 256kb or 1mb');
    return { text: defaultValue, bytes: BYTE_MULTIPLIERS['mb'] ?? 0 };
  }
  const amount = Number.parseInt(match[1] ?? '0', 10);
  const unit = (match[2] ?? 'b').toLowerCase();
  const multiplier = BYTE_MULTIPLIERS[unit] ?? 1;
  const bytes = amount * multiplier;
  if (bytes < 1 || bytes > MAX_BODY_BYTES) {
    collector.add(variable, `must be between 1 byte and ${MAX_BODY_BYTES} bytes`);
    return { text: defaultValue, bytes: BYTE_MULTIPLIERS['mb'] ?? 0 };
  }
  return { text: value, bytes };
}

function readBucketName(
  env: EnvSource,
  collector: IssueCollector,
  variable: string,
  required: boolean,
): string | undefined {
  const value = rawValue(env, variable);
  if (value === undefined) {
    if (required) {
      collector.add(variable, 'is required but was not provided');
    }
    return undefined;
  }
  if (!S3_BUCKET_PATTERN.test(value)) {
    collector.add(variable, 'must be a valid S3 bucket name (3-63 characters, lowercase)');
    return undefined;
  }
  if (value.includes('..') || IPV4_LIKE_PATTERN.test(value)) {
    collector.add(
      variable,
      'must be a valid S3 bucket name (no consecutive dots, not an IP address)',
    );
    return undefined;
  }
  return value;
}

/**
 * Credential values that live in this repository, so they are not credentials at all.
 *
 * Every entry is the exact value published in `.env.example` for local development. A
 * production-like deployment that starts with one of these is running on a secret every
 * reader of the source tree knows, which is the configuration failure SEC-216 exists to
 * catch. Checking by literal value rather than by a "looks weak" heuristic keeps the rule
 * objective: it can name the reason, and it cannot fire on a generated key.
 */
const PUBLISHED_DEVELOPMENT_SECRETS: readonly {
  readonly description: string;
  readonly value: string;
}[] = [
  { description: 'local application database password', value: 'saas_app_local_dev_pw' },
  { description: 'local migrator database password', value: 'saas_migrator_local_dev_pw' },
  { description: 'local Redis password', value: 'saas_redis_local_dev_pw' },
  { description: 'local object storage secret', value: 'saas_local_secret_dev_only' },
  { description: 'local MFA encryption key', value: 'a'.repeat(64) },
];

/**
 * Refuses published development secrets in a production-like environment.
 *
 * Two independent rules, both stated as facts rather than guesses:
 *  1. a value that appears in `.env.example` verbatim, and
 *  2. an encryption key that is one repeated character, which no generated key ever is.
 */
function rejectPublishedSecrets(
  collector: IssueCollector,
  isProductionLike: boolean,
  values: readonly { readonly variable: string; readonly value: string | null }[],
): void {
  if (!isProductionLike) {
    return;
  }
  for (const { variable, value } of values) {
    if (value === null || value === '') {
      continue;
    }
    const published = PUBLISHED_DEVELOPMENT_SECRETS.find((entry) => value.includes(entry.value));
    if (published !== undefined) {
      collector.add(
        variable,
        `uses the ${published.description} that is published in .env.example; production requires a generated secret`,
      );
      continue;
    }
    if (variable === 'AUTH_MFA_ENCRYPTION_KEY' && /^(.)\1+$/u.test(value)) {
      collector.add(
        variable,
        'is a single repeated character, which is not a generated AES-256 key',
      );
    }
  }
}

/** Throws a non-secret internal error when a validated value is unexpectedly absent. */
function requireValue<T>(value: T | undefined | null, variable: string): T {
  if (value === undefined || value === null) {
    // Unreachable in practice: an absent or invalid variable records an issue and
    // the collector throws before this point. This guard exists so a future edit
    // that forgets to record an issue fails loudly instead of putting `undefined`
    // into the configuration object.
    throw new Error(`Internal error: ${variable} was neither provided nor reported as invalid`);
  }
  return value;
}

/**
 * Parses and validates the complete application configuration.
 *
 * @throws {ConfigurationError} when one or more variables are missing or invalid.
 */
export function parseEnvironment(env: EnvSource): AppConfig {
  const collector = new IssueCollector();

  const environmentValue = readString(env, collector, 'NODE_ENV', {
    defaultValue: 'development',
    allowedValues: RUNTIME_ENVIRONMENTS,
  });
  const environment = (environmentValue ?? 'development') as RuntimeEnvironment;
  const isProductionLike = environment === 'staging' || environment === 'production';

  // Values are read WITHOUT throwing so that every problem is collected and
  // reported in a single, actionable message. Absent/invalid values are only
  // asserted when the configuration object is assembled, after the collector has
  // had a chance to raise all of its issues.
  const serviceName = readString(env, collector, 'SERVICE_NAME', {
    defaultValue: 'saas-api',
    pattern: SERVICE_NAME_PATTERN,
    patternHint: 'a lowercase slug such as saas-api',
  });

  const version = readString(env, collector, 'APP_VERSION', {
    defaultValue: '0.1.0',
    pattern: VERSION_PATTERN,
    patternHint: 'a version string such as 0.1.0',
  });

  const logLevel = readString(env, collector, 'LOG_LEVEL', {
    defaultValue: 'info',
    allowedValues: LOG_LEVELS,
  }) as LogLevel | undefined;

  const apiPort = readInteger(env, collector, 'API_PORT', {
    defaultValue: 3001,
    min: 1,
    max: 65535,
  });

  const apiPublicBaseUrl =
    readUrl(env, collector, 'API_PUBLIC_BASE_URL', {
      required: isProductionLike,
      allowedProtocols: ['http', 'https'],
    }) ?? null;

  const allowedOrigins = readOriginList(env, collector, 'WEB_ALLOWED_ORIGINS', {
    required: isProductionLike,
    defaultValue: ['http://127.0.0.1:3000', 'http://localhost:3000'],
    allowWildcard: !isProductionLike,
  });

  const enableDiagnostics = readBoolean(env, collector, 'ENABLE_DIAGNOSTICS', {
    defaultValue: false,
  });
  if (environment === 'production' && enableDiagnostics) {
    collector.add('ENABLE_DIAGNOSTICS', 'must be false in production');
  }

  const enableApiDocs = readBoolean(env, collector, 'ENABLE_API_DOCS', {
    defaultValue: !isProductionLike,
  });
  if (isProductionLike && enableApiDocs) {
    collector.add('ENABLE_API_DOCS', 'must be false outside development and test');
  }

  // ── SaaS PostgreSQL ────────────────────────────────────────────────────────
  const databaseUrl = readUrl(env, collector, 'DATABASE_URL', {
    required: true,
    allowedProtocols: ['postgres', 'postgresql'],
    allowCredentials: true,
  });

  const databasePoolMax = readInteger(env, collector, 'DATABASE_POOL_MAX', {
    defaultValue: 10,
    min: 1,
    max: 100,
  });
  const databaseConnectTimeoutMs = readInteger(env, collector, 'DATABASE_CONNECT_TIMEOUT_MS', {
    defaultValue: 5000,
    min: 500,
    max: 120000,
  });
  const databaseStatementTimeoutMs = readInteger(env, collector, 'DATABASE_STATEMENT_TIMEOUT_MS', {
    defaultValue: 5000,
    min: 100,
    max: 300000,
  });
  const databaseSsl = readBoolean(env, collector, 'DATABASE_SSL', {
    defaultValue: isProductionLike,
  });
  if (isProductionLike && !databaseSsl) {
    collector.add('DATABASE_SSL', 'must be true outside development and test');
  }
  if (databaseUrl !== undefined) {
    try {
      const parsed = new URL(databaseUrl);
      const roleName = decodeURIComponent(parsed.username).toLowerCase();
      if (isProductionLike && RESERVED_ADMIN_DB_ROLES.includes(roleName)) {
        collector.add('DATABASE_URL', 'must not use a database administrative or superuser role');
      }
      if (parsed.pathname === '' || parsed.pathname === '/') {
        collector.add('DATABASE_URL', 'must include a database name in the path');
      }
    } catch {
      collector.add('DATABASE_URL', 'must be a valid connection URL');
    }
  }

  // ── SaaS Redis ─────────────────────────────────────────────────────────────
  const redisUrl = readUrl(env, collector, 'REDIS_URL', {
    required: true,
    allowedProtocols: ['redis', 'rediss'],
    allowCredentials: true,
  });
  if (redisUrl !== undefined) {
    const usesTls = redisUrl.startsWith('rediss://');
    if (isProductionLike && !usesTls) {
      collector.add('REDIS_URL', 'must use TLS (rediss://) outside development and test');
    }
  }
  const redisKeyPrefix = readString(env, collector, 'REDIS_KEY_PREFIX', {
    defaultValue: 'saas:',
    pattern: KEY_PREFIX_PATTERN,
    patternHint: 'a namespace ending in a colon, such as saas:',
  });
  const redisConnectTimeoutMs = readInteger(env, collector, 'REDIS_CONNECT_TIMEOUT_MS', {
    defaultValue: 3000,
    min: 500,
    max: 60000,
  });
  const redisMaxRetries = readInteger(env, collector, 'REDIS_MAX_RETRIES', {
    defaultValue: 3,
    min: 0,
    max: 10,
  });

  // ── Private object storage ─────────────────────────────────────────────────
  const storageEndpoint = readUrl(env, collector, 'STORAGE_ENDPOINT', {
    required: true,
    allowedProtocols: ['http', 'https'],
  });
  const storageBucket = readBucketName(env, collector, 'STORAGE_BUCKET', true);
  const storageRegion = readString(env, collector, 'STORAGE_REGION', {
    defaultValue: 'us-east-1',
    pattern: REGION_PATTERN,
    patternHint: 'a region slug such as us-east-1',
  });
  const storageAccessKeyId = readString(env, collector, 'STORAGE_ACCESS_KEY_ID', {
    required: true,
    minLength: 3,
    maxLength: 256,
  });
  const storageSecretAccessKey = readString(env, collector, 'STORAGE_SECRET_ACCESS_KEY', {
    required: true,
    minLength: 8,
    maxLength: 512,
  });
  const storageForcePathStyle = readBoolean(env, collector, 'STORAGE_FORCE_PATH_STYLE', {
    defaultValue: true,
  });
  if (isProductionLike && storageForcePathStyle) {
    collector.add(
      'STORAGE_FORCE_PATH_STYLE',
      'must be false outside development and test (cloud object storage uses virtual-host style)',
    );
  }
  const storageMaxObjectBytes = readInteger(env, collector, 'STORAGE_MAX_OBJECT_BYTES', {
    defaultValue: 5 * 1024 * 1024,
    min: 1024,
    max: MAX_BODY_BYTES,
  });
  const storageSignedUrlTtlSeconds = readInteger(env, collector, 'STORAGE_SIGNED_URL_TTL_SECONDS', {
    defaultValue: 60,
    min: 15,
    max: 3600,
  });
  const storageAutoCreateBucket = readBoolean(env, collector, 'STORAGE_AUTO_CREATE_BUCKET', {
    defaultValue: false,
  });
  if (isProductionLike && storageAutoCreateBucket) {
    collector.add('STORAGE_AUTO_CREATE_BUCKET', 'must be false outside development and test');
  }

  // Phase 6 template packages. The brief asks for these limits to be configuration-driven (§4.3),
  // so they are read like every other limit instead of drifting upward as constants in code. The
  // defaults are conservative: a template is a handful of JSON files, not a media bundle.
  const templatePackageMaxBytes = readInteger(env, collector, 'TEMPLATE_PACKAGE_MAX_BYTES', {
    // 5 MB, matching the default object-storage ceiling: a workflow export is a handful of JSON
    // files. Raising this means raising STORAGE_MAX_OBJECT_BYTES too, which the check below says.
    defaultValue: 5 * 1024 * 1024,
    min: 1024,
    max: 100 * 1024 * 1024,
  });
  const templatePackageMaxUncompressedBytes = readInteger(
    env,
    collector,
    'TEMPLATE_PACKAGE_MAX_UNCOMPRESSED_BYTES',
    { defaultValue: 25 * 1024 * 1024, min: 1024, max: 500 * 1024 * 1024 },
  );
  const templatePackageMaxEntries = readInteger(env, collector, 'TEMPLATE_PACKAGE_MAX_ENTRIES', {
    defaultValue: 200,
    min: 1,
    max: 2000,
  });
  // An uncompressed budget below the compressed one would refuse a legitimate package for no
  // reason, so the relationship is refused at startup rather than discovered by the first upload.
  if (
    templatePackageMaxBytes !== undefined &&
    templatePackageMaxUncompressedBytes !== undefined &&
    templatePackageMaxUncompressedBytes < templatePackageMaxBytes
  ) {
    collector.add(
      'TEMPLATE_PACKAGE_MAX_UNCOMPRESSED_BYTES',
      'must be at least TEMPLATE_PACKAGE_MAX_BYTES, or a package at the size limit would be refused after decompression',
    );
  }
  // The storage layer has its own ceiling, and a package it cannot hold would fail after validation
  // instead of before it — after the archive was accepted and before anything is stored. Rather than
  // refusing to start (a smaller object ceiling is a legitimate operator choice, and refusing would
  // make the whole API unusable because of one route), the effective upload limit is the smaller of
  // the two. It is not a silent downgrade: the derived value is what the route enforces and what a
  // `413` describes.
  const effectiveTemplatePackageMaxBytes =
    templatePackageMaxBytes === undefined || storageMaxObjectBytes === undefined
      ? templatePackageMaxBytes
      : Math.min(templatePackageMaxBytes, storageMaxObjectBytes);

  // ── AI gateway (Phase 7) ───────────────────────────────────────────────────
  // An unset base URL is not an error: it means this deployment has no gateway, which the AI routes
  // then report as `AI_GATEWAY_UNAVAILABLE / gateway_not_configured`. A master key without a base
  // URL (or the reverse) is half a configuration and IS an error, because it can only ever fail at
  // request time.
  const aiGatewayBaseUrl =
    readUrl(env, collector, 'AI_GATEWAY_BASE_URL', {
      allowedProtocols: ['http', 'https'],
    }) ?? null;
  // Read through the same string reader as every other value, so a too-short or whitespace-only key is
  // a startup problem rather than a request-time 401 nobody can explain.
  const aiGatewayMasterKey =
    readString(env, collector, 'AI_GATEWAY_MASTER_KEY', { minLength: 16, maxLength: 512 }) ?? null;
  if ((aiGatewayBaseUrl === null) !== (aiGatewayMasterKey === null)) {
    collector.add(
      'AI_GATEWAY_BASE_URL',
      'AI_GATEWAY_BASE_URL and AI_GATEWAY_MASTER_KEY must be set together, or both left unset',
    );
  }
  const aiRequestTimeoutMs = readInteger(env, collector, 'AI_REQUEST_TIMEOUT_MS', {
    defaultValue: 20000,
    min: 1000,
    max: 120000,
  });
  const aiMaxOutputTokens = readInteger(env, collector, 'AI_MAX_OUTPUT_TOKENS', {
    defaultValue: 4096,
    min: 1,
    max: 200000,
  });

  // ── Billing ────────────────────────────────────────────────────────────────
  // Credentials are all-or-none; a partial set can only fail at request time. Messages name the
  // variable and never the value.
  const razorpayKeyId = readString(env, collector, 'RAZORPAY_KEY_ID', { maxLength: 256 });
  const razorpayKeySecret = readString(env, collector, 'RAZORPAY_KEY_SECRET', {
    minLength: 16,
    maxLength: 512,
  });
  const razorpayWebhookSecret = readString(env, collector, 'RAZORPAY_WEBHOOK_SECRET', {
    minLength: 16,
    maxLength: 512,
  });
  const razorpayPresent = [
    rawValue(env, 'RAZORPAY_KEY_ID'),
    rawValue(env, 'RAZORPAY_KEY_SECRET'),
    rawValue(env, 'RAZORPAY_WEBHOOK_SECRET'),
  ].filter((value) => value !== undefined).length;
  if (razorpayPresent !== 0 && razorpayPresent !== 3) {
    collector.add(
      'RAZORPAY_KEY_ID',
      'RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET must all be set together, or all left unset',
    );
  }
  const billingEnforcement = (readString(env, collector, 'BILLING_ENFORCEMENT', {
    defaultValue: 'off',
    allowedValues: ['off', 'on'],
  }) ?? 'off') as 'off' | 'on';
  const billingPastDueGraceDays = readInteger(env, collector, 'BILLING_PAST_DUE_GRACE_DAYS', {
    defaultValue: 3,
    min: 0,
    max: 30,
  });
  const billingProviderTimeoutMs = readInteger(env, collector, 'BILLING_PROVIDER_TIMEOUT_MS', {
    defaultValue: 10000,
    min: 1000,
    max: 30000,
  });
  const billingReturnUrl =
    readUrl(env, collector, 'BILLING_RETURN_URL', { allowedProtocols: ['http', 'https'] }) ?? null;

  // ── Alerting ───────────────────────────────────────────────────────────────
  // https only and no embedded credentials: the URL itself is the destination's secret.
  const alertWebhookUrl =
    readUrl(env, collector, 'ALERT_WEBHOOK_URL', {
      allowedProtocols: ['https'],
      allowCredentials: false,
    }) ?? null;
  const alertCooldownSeconds = readInteger(env, collector, 'ALERT_COOLDOWN_SECONDS', {
    defaultValue: 300,
    min: 10,
    max: 86400,
  });

  // ── HTTP limits ────────────────────────────────────────────────────────────
  const bodyLimit = readByteSize(env, collector, 'HTTP_BODY_LIMIT', '1mb');
  const requestTimeoutMs = readInteger(env, collector, 'HTTP_REQUEST_TIMEOUT_MS', {
    defaultValue: 15000,
    min: 1000,
    max: 120000,
  });
  const trustProxy = readBoolean(env, collector, 'TRUST_PROXY', { defaultValue: false });

  // ── Observability ──────────────────────────────────────────────────────────
  const otelEnabled = readBoolean(env, collector, 'OTEL_ENABLED', { defaultValue: false });
  const otlpEndpoint =
    readUrl(env, collector, 'OTEL_EXPORTER_OTLP_ENDPOINT', {
      required: otelEnabled,
      allowedProtocols: ['http', 'https'],
    }) ?? null;
  const traceSampleRatio = readNumber(env, collector, 'OTEL_TRACE_SAMPLE_RATIO', {
    defaultValue: 0.1,
    min: 0,
    max: 1,
  });

  // ── Phase 4: identity ──────────────────────────────────────────────────────────
  //
  // Session and MFA settings are read here rather than hard-coded in the services so
  // an operator can tighten them per environment. The MFA key is required: a missing
  // key must stop the process, not silently disable seed encryption.
  const sessionCookieName = readString(env, collector, 'AUTH_SESSION_COOKIE_NAME', {
    defaultValue: 'saas_session',
    pattern: /^[A-Za-z][A-Za-z0-9_-]{2,63}$/u,
    patternHint: 'a cookie name such as saas_session',
  });
  const csrfCookieName = readString(env, collector, 'AUTH_CSRF_COOKIE_NAME', {
    defaultValue: 'saas_csrf',
    pattern: /^[A-Za-z][A-Za-z0-9_-]{2,63}$/u,
    patternHint: 'a cookie name such as saas_csrf',
  });
  const sessionCookieSecure = readBoolean(env, collector, 'AUTH_SESSION_COOKIE_SECURE', {
    defaultValue: isProductionLike,
  });
  const sessionIdleTimeoutMinutes = readInteger(
    env,
    collector,
    'AUTH_SESSION_IDLE_TIMEOUT_MINUTES',
    {
      defaultValue: 60,
      min: 5,
      max: 1440,
    },
  );
  const sessionAbsoluteTimeoutHours = readInteger(
    env,
    collector,
    'AUTH_SESSION_ABSOLUTE_TIMEOUT_HOURS',
    { defaultValue: 720, min: 1, max: 8760 },
  );
  const mfaEncryptionKey = readString(env, collector, 'AUTH_MFA_ENCRYPTION_KEY', {
    required: true,
    minLength: 64,
    maxLength: 64,
    pattern: /^[0-9a-f]{64}$/u,
    patternHint: '64 lowercase hex characters (a 32-byte AES-256 key)',
  });
  const mfaEncryptionKeyId = readString(env, collector, 'AUTH_MFA_ENCRYPTION_KEY_ID', {
    defaultValue: 'v1',
    pattern: /^[A-Za-z0-9._-]{1,32}$/u,
    patternHint: 'a short key identifier such as v1',
  });

  // A secret that is published in this repository is not a secret. Checked for every
  // environment-shaped value here so a production deployment cannot start with the local
  // development credentials someone copied out of `.env.example` (SEC-216).
  rejectPublishedSecrets(collector, isProductionLike, [
    { variable: 'DATABASE_URL', value: rawValue(env, 'DATABASE_URL') ?? null },
    { variable: 'REDIS_URL', value: rawValue(env, 'REDIS_URL') ?? null },
    {
      variable: 'STORAGE_SECRET_ACCESS_KEY',
      value: rawValue(env, 'STORAGE_SECRET_ACCESS_KEY') ?? null,
    },
    { variable: 'MAIL_SMTP_PASSWORD', value: rawValue(env, 'MAIL_SMTP_PASSWORD') ?? null },
    { variable: 'AUTH_MFA_ENCRYPTION_KEY', value: mfaEncryptionKey ?? null },
  ]);
  const totpIssuer = readString(env, collector, 'AUTH_TOTP_ISSUER', {
    defaultValue: serviceName ?? 'SaaS Platform',
    maxLength: 64,
  });
  const emailLinkBaseUrl = readUrl(env, collector, 'AUTH_EMAIL_LINK_BASE_URL', {
    required: isProductionLike,
    allowedProtocols: ['http', 'https'],
    allowCredentials: false,
  });
  const loginRateLimitMaxAttempts = readInteger(env, collector, 'AUTH_LOGIN_RATE_LIMIT_ATTEMPTS', {
    defaultValue: 10,
    min: 3,
    max: 100,
  });
  const loginRateLimitWindowSeconds = readInteger(
    env,
    collector,
    'AUTH_LOGIN_RATE_LIMIT_WINDOW_SECONDS',
    { defaultValue: 300, min: 30, max: 3600 },
  );
  const sensitiveRateLimitMaxAttempts = readInteger(
    env,
    collector,
    'AUTH_SENSITIVE_RATE_LIMIT_ATTEMPTS',
    { defaultValue: 5, min: 2, max: 50 },
  );
  const sensitiveRateLimitWindowSeconds = readInteger(
    env,
    collector,
    'AUTH_SENSITIVE_RATE_LIMIT_WINDOW_SECONDS',
    { defaultValue: 900, min: 60, max: 86400 },
  );
  const invitationRateLimitMaxAttempts = readInteger(
    env,
    collector,
    'INVITATION_RATE_LIMIT_ATTEMPTS',
    { defaultValue: 30, min: 3, max: 500 },
  );
  const invitationRateLimitWindowSeconds = readInteger(
    env,
    collector,
    'INVITATION_RATE_LIMIT_WINDOW_SECONDS',
    { defaultValue: 3600, min: 60, max: 86400 },
  );

  // A secure cookie over plain http simply never comes back, so a mismatch is a
  // configuration error rather than a silent authentication failure.
  if (sessionCookieSecure && apiPublicBaseUrl !== null && apiPublicBaseUrl.startsWith('http://')) {
    collector.add(
      'AUTH_SESSION_COOKIE_SECURE',
      'is true while API_PUBLIC_BASE_URL is plain http, so the session cookie would never be returned',
    );
  }

  // ── Phase 4: mail ──────────────────────────────────────────────────────────────
  const mailDriverValue = readString(env, collector, 'MAIL_DRIVER', {
    defaultValue: 'disabled',
    allowedValues: ['disabled', 'capture', 'smtp'],
  });
  const mailDriver = (mailDriverValue ?? 'disabled') as 'disabled' | 'capture' | 'smtp';
  const mailFromAddress = readString(env, collector, 'MAIL_FROM_ADDRESS', {
    required: mailDriver === 'smtp' || isProductionLike,
    maxLength: 254,
    pattern: /^[^@\s]+@[^@\s]+\.[^@\s]+$/u,
    patternHint: 'an email address such as no-reply@example.com',
  });
  const mailCaptureDir = readString(env, collector, 'MAIL_CAPTURE_DIR', {
    defaultValue: './artifacts/mail',
    maxLength: 512,
  });
  const smtpHost = readString(env, collector, 'MAIL_SMTP_HOST', {
    required: mailDriver === 'smtp',
    maxLength: 255,
  });
  const smtpPort = readInteger(env, collector, 'MAIL_SMTP_PORT', {
    defaultValue: 587,
    min: 1,
    max: 65535,
  });
  const smtpSecure = readBoolean(env, collector, 'MAIL_SMTP_SECURE', { defaultValue: false });
  const smtpUser = readString(env, collector, 'MAIL_SMTP_USER', { maxLength: 255 });
  const smtpPassword = readString(env, collector, 'MAIL_SMTP_PASSWORD', { maxLength: 512 });

  if (mailDriver === 'capture' && isProductionLike) {
    collector.add(
      'MAIL_DRIVER',
      'must be smtp in staging and production; a capture sink is a development-only sink',
    );
  }
  if (mailDriver === 'disabled' && isProductionLike) {
    collector.add(
      'MAIL_DRIVER',
      'must be smtp in staging and production; verification and invitation mail cannot be disabled there',
    );
  }
  if (smtpUser !== undefined && smtpPassword === undefined) {
    collector.add('MAIL_SMTP_PASSWORD', 'is required when MAIL_SMTP_USER is set');
  }

  if (!collector.isEmpty) {
    throw new ConfigurationError(collector.issues);
  }

  return {
    environment,
    serviceName: requireValue(serviceName, 'SERVICE_NAME'),
    version: requireValue(version, 'APP_VERSION'),
    logLevel: requireValue(logLevel, 'LOG_LEVEL'),
    enableDiagnostics,
    enableApiDocs,
    api: {
      port: requireValue(apiPort, 'API_PORT'),
      publicBaseUrl: apiPublicBaseUrl,
      allowedOrigins: requireValue(allowedOrigins, 'WEB_ALLOWED_ORIGINS'),
    },
    database: {
      url: requireValue(databaseUrl, 'DATABASE_URL'),
      poolMax: requireValue(databasePoolMax, 'DATABASE_POOL_MAX'),
      connectTimeoutMs: requireValue(databaseConnectTimeoutMs, 'DATABASE_CONNECT_TIMEOUT_MS'),
      statementTimeoutMs: requireValue(databaseStatementTimeoutMs, 'DATABASE_STATEMENT_TIMEOUT_MS'),
      ssl: databaseSsl,
    },
    redis: {
      url: requireValue(redisUrl, 'REDIS_URL'),
      keyPrefix: requireValue(redisKeyPrefix, 'REDIS_KEY_PREFIX'),
      connectTimeoutMs: requireValue(redisConnectTimeoutMs, 'REDIS_CONNECT_TIMEOUT_MS'),
      maxRetries: requireValue(redisMaxRetries, 'REDIS_MAX_RETRIES'),
    },
    storage: {
      endpoint: requireValue(storageEndpoint, 'STORAGE_ENDPOINT'),
      region: requireValue(storageRegion, 'STORAGE_REGION'),
      bucket: requireValue(storageBucket, 'STORAGE_BUCKET'),
      accessKeyId: requireValue(storageAccessKeyId, 'STORAGE_ACCESS_KEY_ID'),
      secretAccessKey: requireValue(storageSecretAccessKey, 'STORAGE_SECRET_ACCESS_KEY'),
      forcePathStyle: storageForcePathStyle,
      maxObjectBytes: requireValue(storageMaxObjectBytes, 'STORAGE_MAX_OBJECT_BYTES'),
      signedUrlTtlSeconds: requireValue(
        storageSignedUrlTtlSeconds,
        'STORAGE_SIGNED_URL_TTL_SECONDS',
      ),
      autoCreateBucket: storageAutoCreateBucket,
    },
    http: {
      bodyLimit: bodyLimit.text,
      bodyLimitBytes: bodyLimit.bytes,
      requestTimeoutMs: requireValue(requestTimeoutMs, 'HTTP_REQUEST_TIMEOUT_MS'),
      trustProxy,
    },
    templates: {
      // Derived: see `effectiveTemplatePackageMaxBytes` — the ceiling is the smaller of the configured
      // upload limit and what one stored object may be.
      maxPackageBytes: requireValue(effectiveTemplatePackageMaxBytes, 'TEMPLATE_PACKAGE_MAX_BYTES'),
      maxUncompressedBytes: requireValue(
        templatePackageMaxUncompressedBytes,
        'TEMPLATE_PACKAGE_MAX_UNCOMPRESSED_BYTES',
      ),
      maxEntries: requireValue(templatePackageMaxEntries, 'TEMPLATE_PACKAGE_MAX_ENTRIES'),
    },
    ai: {
      gatewayBaseUrl: aiGatewayBaseUrl,
      gatewayMasterKey: aiGatewayMasterKey,
      requestTimeoutMs: requireValue(aiRequestTimeoutMs, 'AI_REQUEST_TIMEOUT_MS'),
      maxOutputTokens: requireValue(aiMaxOutputTokens, 'AI_MAX_OUTPUT_TOKENS'),
    },
    auth: {
      sessionCookieName: requireValue(sessionCookieName, 'AUTH_SESSION_COOKIE_NAME'),
      csrfCookieName: requireValue(csrfCookieName, 'AUTH_CSRF_COOKIE_NAME'),
      sessionCookieSecure,
      sessionIdleTimeoutMinutes: requireValue(
        sessionIdleTimeoutMinutes,
        'AUTH_SESSION_IDLE_TIMEOUT_MINUTES',
      ),
      sessionAbsoluteTimeoutHours: requireValue(
        sessionAbsoluteTimeoutHours,
        'AUTH_SESSION_ABSOLUTE_TIMEOUT_HOURS',
      ),
      mfaEncryptionKey: requireValue(mfaEncryptionKey, 'AUTH_MFA_ENCRYPTION_KEY'),
      mfaEncryptionKeyId: requireValue(mfaEncryptionKeyId, 'AUTH_MFA_ENCRYPTION_KEY_ID'),
      totpIssuer: requireValue(totpIssuer, 'AUTH_TOTP_ISSUER'),
      // Falling back to the first trusted browser origin keeps local links usable
      // without inventing a second source of truth for where the UI lives.
      emailLinkBaseUrl: requireValue(
        emailLinkBaseUrl ?? requireValue(allowedOrigins, 'WEB_ALLOWED_ORIGINS')[0],
        'AUTH_EMAIL_LINK_BASE_URL',
      ),
      loginRateLimit: {
        maxAttempts: requireValue(loginRateLimitMaxAttempts, 'AUTH_LOGIN_RATE_LIMIT_ATTEMPTS'),
        windowSeconds: requireValue(
          loginRateLimitWindowSeconds,
          'AUTH_LOGIN_RATE_LIMIT_WINDOW_SECONDS',
        ),
      },
      sensitiveRateLimit: {
        maxAttempts: requireValue(
          sensitiveRateLimitMaxAttempts,
          'AUTH_SENSITIVE_RATE_LIMIT_ATTEMPTS',
        ),
        windowSeconds: requireValue(
          sensitiveRateLimitWindowSeconds,
          'AUTH_SENSITIVE_RATE_LIMIT_WINDOW_SECONDS',
        ),
      },
      invitationRateLimit: {
        maxAttempts: requireValue(invitationRateLimitMaxAttempts, 'INVITATION_RATE_LIMIT_ATTEMPTS'),
        windowSeconds: requireValue(
          invitationRateLimitWindowSeconds,
          'INVITATION_RATE_LIMIT_WINDOW_SECONDS',
        ),
      },
    },
    mail: {
      driver: mailDriver,
      fromAddress: mailFromAddress ?? null,
      captureDir: requireValue(mailCaptureDir, 'MAIL_CAPTURE_DIR'),
      smtp: {
        host: smtpHost ?? null,
        port: requireValue(smtpPort, 'MAIL_SMTP_PORT'),
        secure: smtpSecure,
        user: smtpUser ?? null,
        password: smtpPassword ?? null,
      },
    },
    billing: {
      razorpay:
        razorpayKeyId !== undefined &&
        razorpayKeySecret !== undefined &&
        razorpayWebhookSecret !== undefined
          ? {
              keyId: razorpayKeyId,
              keySecret: razorpayKeySecret,
              webhookSecret: razorpayWebhookSecret,
            }
          : null,
      enforcement: billingEnforcement,
      pastDueGraceDays: requireValue(billingPastDueGraceDays, 'BILLING_PAST_DUE_GRACE_DAYS'),
      providerTimeoutMs: requireValue(billingProviderTimeoutMs, 'BILLING_PROVIDER_TIMEOUT_MS'),
      returnUrl: billingReturnUrl,
    },
    alerts: {
      webhookUrl: alertWebhookUrl,
      cooldownSeconds: requireValue(alertCooldownSeconds, 'ALERT_COOLDOWN_SECONDS'),
    },
    observability: {
      otelEnabled,
      otlpEndpoint,
      traceSampleRatio,
    },
  };
}
