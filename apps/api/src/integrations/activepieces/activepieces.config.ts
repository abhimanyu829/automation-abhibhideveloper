import type { ConfigIssue } from '../../config/parse-env';

/**
 * Configuration for the Activepieces adapter, validated at startup.
 *
 * Design rules that matter more than the field list:
 *
 * 1. **Default closed.** Every capability switch defaults to false. An operator enables a feature
 *    explicitly, and enabling it validates its prerequisites.
 * 2. **A disabled feature never reaches the vendor.** The adapter consults this config before it
 *    builds a request, so a disabled capability cannot produce an accidental paid call.
 * 3. **The version is an expectation, not a suggestion.** `expectedVersion` is pinned; a mismatch
 *    is a startup error rather than a warning, because an unpinned server invalidates the SDK
 *    compatibility review (ADR-014).
 * 4. **No credential values here.** This config holds *references* to secrets and safe
 *    non-secret settings. The signing key and API key are read by the components that need them,
 *    never stored in a config object that might be logged.
 */

/** The release this integration is reviewed against. Changing it requires an approved ADR. */
export const PINNED_ACTIVEPIECES_VERSION = '0.95.0';

/**
 * The Embed SDK version proven compatible with the pinned server in
 * `docs/phase-5/pre-implementation-audit.md` §9.3. Exact, never a range: the vendor's CDN serves a
 * different behaviour per version, so a floating version would silently change our runtime.
 */
export const PINNED_EMBED_SDK_VERSION = '0.17.0';

export const EMBED_SDK_CDN_ORIGIN = 'https://cdn.activepieces.com';

export interface ActivepiecesConfig {
  /** Server-side base origin, e.g. `http://ap-app:80`. Never handed to a browser. */
  readonly baseUrl: string | null;
  /** Origin the browser loads the embedded builder from. Public, TLS, separately configured. */
  readonly publicEmbedUrl: string | null;
  readonly expectedVersion: string;
  readonly sdkVersion: string;
  /** Support switches. All false unless an operator turns them on. */
  readonly embedEnabled: boolean;
  readonly projectApiEnabled: boolean;
  readonly workflowActivationEnabled: boolean;
  readonly webhookTriggersEnabled: boolean;
  readonly scheduledTriggersEnabled: boolean;
  /** Secret *references*, never values. Presence is what the gate checks. */
  readonly apiKeySecretRef: string | null;
  readonly embedSigningKeySecretRef: string | null;
  readonly embedSigningKeyId: string | null;
  /** Bounded I/O. */
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  /** Phase 3 dependency: without a verified public origin nothing may be activated. */
  readonly phase3IngressReady: boolean;
}

export interface ActivepiecesConfigResult {
  readonly config: ActivepiecesConfig;
  readonly issues: readonly ConfigIssue[];
}

export type ActivepiecesEnv = Readonly<Record<string, string | undefined>>;

const FEATURE_SWITCHES = [
  'ACTIVEPIECES_EMBED_ENABLED',
  'ACTIVEPIECES_PROJECT_API_ENABLED',
  'ACTIVEPIECES_WORKFLOW_ACTIVATION_ENABLED',
  'ACTIVEPIECES_WEBHOOK_TRIGGERS_ENABLED',
  'ACTIVEPIECES_SCHEDULED_TRIGGERS_ENABLED',
] as const;

/** Only these literals enable a switch. `"1"`, `"yes"` and `"on"` are rejected, not guessed at. */
const TRUE_LITERALS = new Set(['true']);
const FALSE_LITERALS = new Set(['false']);

const SEMVER = /^\d+\.\d+\.\d+$/u;
const FLOATING = /(latest|\^|~|\*|x\.|\s|\|\|)/iu;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RESPONSE_BYTES = 512 * 1024;

interface Collector {
  readonly issues: ConfigIssue[];
  add(variable: string, message: string): void;
}

function createCollector(): Collector {
  const issues: ConfigIssue[] = [];
  return {
    issues,
    add(variable: string, message: string): void {
      issues.push({ variable, message });
    },
  };
}

function readSwitch(env: ActivepiecesEnv, collector: Collector, variable: string): boolean {
  const raw = env[variable];
  if (raw === undefined || raw === '') return false;
  const normalized = raw.trim().toLowerCase();
  if (TRUE_LITERALS.has(normalized)) return true;
  if (FALSE_LITERALS.has(normalized)) return false;
  collector.add(variable, 'must be exactly "true" or "false"');
  return false;
}

/**
 * Parses an origin: scheme + host + optional port, and nothing else.
 *
 * A URL carrying a path, query, fragment or embedded credentials is rejected rather than silently
 * trimmed — a base URL with a path is how an operator ends up pointing the adapter at a different
 * API surface than the reviewed one.
 */
function readOrigin(
  env: ActivepiecesEnv,
  collector: Collector,
  variable: string,
  options: { requireHttps: boolean },
): string | null {
  const raw = env[variable];
  if (raw === undefined || raw.trim() === '') return null;

  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    collector.add(variable, 'must be an absolute URL');
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    collector.add(variable, 'must use http or https');
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    collector.add(variable, 'must not contain credentials');
    return null;
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    collector.add(variable, 'must be an origin only (no path, query, or fragment)');
    return null;
  }
  if (options.requireHttps && parsed.protocol !== 'https:') {
    collector.add(variable, 'must use https when the integration is enabled outside development');
    return null;
  }
  return parsed.origin;
}

function readVersion(
  env: ActivepiecesEnv,
  collector: Collector,
  variable: string,
  fallback: string,
): string {
  const raw = env[variable];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = raw.trim();
  if (FLOATING.test(value)) {
    collector.add(variable, 'must be an exact version; floating versions are not allowed');
    return fallback;
  }
  if (!SEMVER.test(value)) {
    collector.add(variable, 'must be an exact semver version such as 0.95.0');
    return fallback;
  }
  return value;
}

function readBoundedInteger(
  env: ActivepiecesEnv,
  collector: Collector,
  variable: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[variable];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < min || value > max) {
    collector.add(variable, `must be an integer between ${String(min)} and ${String(max)}`);
    return fallback;
  }
  return value;
}

/**
 * Reference-only secret settings. A value that looks like material rather than a reference is
 * rejected: the brief forbids secrets in this object, and accepting one here is exactly how a
 * secret ends up in a log line.
 */
function readSecretRef(
  env: ActivepiecesEnv,
  collector: Collector,
  variable: string,
): string | null {
  const raw = env[variable];
  if (raw === undefined || raw.trim() === '') return null;
  const value = raw.trim();
  if (value.length > 200 || /\s/u.test(value)) {
    collector.add(variable, 'must be a secret reference (no whitespace, at most 200 characters)');
    return null;
  }
  return value;
}

/**
 * Validates the Activepieces environment.
 *
 * Returns issues rather than throwing so startup can report every problem at once, matching the
 * existing `parseEnvironment` behaviour.
 */
export function parseActivepiecesEnvironment(
  env: ActivepiecesEnv,
  options: { environment?: string } = {},
): ActivepiecesConfigResult {
  const collector = createCollector();
  const runtimeEnvironment = options.environment ?? env.NODE_ENV ?? 'development';
  const isProduction = runtimeEnvironment === 'production';

  const switches = Object.fromEntries(
    FEATURE_SWITCHES.map((variable) => [variable, readSwitch(env, collector, variable)]),
  ) as Record<(typeof FEATURE_SWITCHES)[number], boolean>;

  const embedEnabled = switches.ACTIVEPIECES_EMBED_ENABLED;
  const projectApiEnabled = switches.ACTIVEPIECES_PROJECT_API_ENABLED;
  const workflowActivationEnabled = switches.ACTIVEPIECES_WORKFLOW_ACTIVATION_ENABLED;
  const webhookTriggersEnabled = switches.ACTIVEPIECES_WEBHOOK_TRIGGERS_ENABLED;
  const scheduledTriggersEnabled = switches.ACTIVEPIECES_SCHEDULED_TRIGGERS_ENABLED;

  const anyFeatureEnabled =
    embedEnabled ||
    projectApiEnabled ||
    workflowActivationEnabled ||
    webhookTriggersEnabled ||
    scheduledTriggersEnabled;

  // TLS is required for anything a real deployment serves. A plaintext base URL is acceptable for
  // the local development stack only, and only while no feature is switched on.
  const baseUrl = readOrigin(env, collector, 'ACTIVEPIECES_BASE_URL', {
    requireHttps: isProduction || anyFeatureEnabled,
  });
  const publicEmbedUrl = readOrigin(env, collector, 'ACTIVEPIECES_PUBLIC_EMBED_URL', {
    requireHttps: isProduction || embedEnabled,
  });

  const expectedVersion = readVersion(
    env,
    collector,
    'ACTIVEPIECES_EXPECTED_VERSION',
    PINNED_ACTIVEPIECES_VERSION,
  );
  const sdkVersion = readVersion(
    env,
    collector,
    'ACTIVEPIECES_EMBED_SDK_VERSION',
    PINNED_EMBED_SDK_VERSION,
  );

  const apiKeySecretRef = readSecretRef(env, collector, 'ACTIVEPIECES_API_KEY_SECRET_REF');
  const embedSigningKeySecretRef = readSecretRef(
    env,
    collector,
    'ACTIVEPIECES_EMBED_SIGNING_KEY_SECRET_REF',
  );
  const embedSigningKeyId = readSecretRef(env, collector, 'ACTIVEPIECES_EMBED_SIGNING_KEY_ID');

  const timeoutMs = readBoundedInteger(
    env,
    collector,
    'ACTIVEPIECES_TIMEOUT_MS',
    DEFAULT_TIMEOUT_MS,
    MIN_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
  );
  const maxResponseBytes = readBoundedInteger(
    env,
    collector,
    'ACTIVEPIECES_MAX_RESPONSE_BYTES',
    DEFAULT_MAX_RESPONSE_BYTES,
    4 * 1024,
    4 * 1024 * 1024,
  );

  // Phase 3 dependency. Default false: absent evidence is the same as "not ready".
  const phase3IngressReady = readSwitch(env, collector, 'PHASE3_PUBLIC_INGRESS_READY');

  // --- Cross-field rules -------------------------------------------------------------------

  if (anyFeatureEnabled && baseUrl === null) {
    collector.add('ACTIVEPIECES_BASE_URL', 'is required when any Activepieces feature is enabled');
  }

  if (embedEnabled) {
    if (publicEmbedUrl === null) {
      collector.add(
        'ACTIVEPIECES_PUBLIC_EMBED_URL',
        'is required when embedding is enabled (the browser needs a public origin)',
      );
    }
    if (embedSigningKeySecretRef === null || embedSigningKeyId === null) {
      collector.add(
        'ACTIVEPIECES_EMBED_SIGNING_KEY_SECRET_REF',
        'is required when embedding is enabled; embed sessions cannot be signed without a key',
      );
    }
  }

  if (projectApiEnabled && apiKeySecretRef === null) {
    collector.add('ACTIVEPIECES_API_KEY_SECRET_REF', 'is required when the project API is enabled');
  }

  // Activation of anything trigger-driven depends on Phase 3 Gate E. Enabling it while ingress is
  // unverified would present a working Activate button over an origin that does not exist.
  if (
    (workflowActivationEnabled || webhookTriggersEnabled || scheduledTriggersEnabled) &&
    !phase3IngressReady
  ) {
    collector.add(
      'ACTIVEPIECES_WORKFLOW_ACTIVATION_ENABLED',
      'cannot be enabled while PHASE3_PUBLIC_INGRESS_READY is false (Phase 3 Gate E)',
    );
  }

  const config: ActivepiecesConfig = {
    baseUrl,
    publicEmbedUrl,
    expectedVersion,
    sdkVersion,
    // A missing prerequisite already produced an issue; forcing the switch off keeps the runtime
    // consistent with the refusal instead of relying on the process to have stopped.
    embedEnabled:
      embedEnabled &&
      publicEmbedUrl !== null &&
      embedSigningKeySecretRef !== null &&
      embedSigningKeyId !== null,
    projectApiEnabled: projectApiEnabled && apiKeySecretRef !== null,
    workflowActivationEnabled: workflowActivationEnabled && phase3IngressReady,
    webhookTriggersEnabled: webhookTriggersEnabled && phase3IngressReady,
    scheduledTriggersEnabled: scheduledTriggersEnabled && phase3IngressReady,
    apiKeySecretRef,
    embedSigningKeySecretRef,
    embedSigningKeyId,
    timeoutMs,
    maxResponseBytes,
    phase3IngressReady,
  };

  return { config, issues: collector.issues };
}
