import type { INestApplication, Type } from '@nestjs/common';
import request from 'supertest';
import { createApplication, type CreatedApplication } from '../../src/bootstrap';
import { loadEnvironmentFiles } from '../../src/config/load-env';
import type { AppConfig } from '../../src/config/parse-env';
import { captureLogs, type LogCapture } from './log-capture';

export interface TestApplication {
  readonly app: INestApplication;
  readonly config: AppConfig;
  readonly logs: LogCapture;
  /** Supertest agent bound to the app's HTTP server (no port is bound). */
  http(): ReturnType<typeof request>;
  close(): Promise<void>;
}

/** Options beyond the environment overrides. */
export interface StartTestApplicationOptions {
  /**
   * Feature modules to mount in addition to the standard root module.
   *
   * Used for a module that exists but is not yet imported by `AppModule` — the identity
   * module is wired there by the release that ships it. Mounting it here still exercises
   * the production bootstrap, so guards, filters, prefix and cookie handling are the real
   * ones rather than a test double.
   */
  readonly extraModules?: readonly Type<unknown>[] | undefined;
}

/**
 * Builds the real application (real configuration validation, real DI graph,
 * real clients) without binding a port.
 *
 * Environment overrides are applied on top of the repository's `.env`, so tests
 * exercise the same code path as `pnpm dev:api`.
 */
export async function startTestApplication(
  overrides: Readonly<Record<string, string | undefined>> = {},
  options: StartTestApplicationOptions = {},
): Promise<TestApplication> {
  loadEnvironmentFiles();

  const env: Record<string, string | undefined> = { ...process.env };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }

  const logs = captureLogs();
  const created: CreatedApplication = await createApplication({
    env,
    loggerDestination: logs.destination,
    prettyLogs: false,
    ...(options.extraModules === undefined ? {} : { extraModules: options.extraModules }),
  });

  return {
    app: created.app,
    config: created.config,
    logs,
    http: () => request(created.app.getHttpServer()),
    close: async () => {
      await created.app.close();
    },
  };
}

/** Repository-local credentials that must never appear in a log line or a response. */
export const FORBIDDEN_STRINGS: readonly string[] = [
  'saas_app_local_dev_pw',
  'saas_migrator_local_dev_pw',
  'saas_redis_local_dev_pw',
  'saas_local_secret_dev_only',
];

/** Asserts that none of the disposable local credentials appear in the given text. */
export function assertNoSecretsInText(text: string): void {
  for (const secret of FORBIDDEN_STRINGS) {
    if (text.includes(secret)) {
      throw new Error(`Response or log output leaked a credential value (${secret.slice(0, 6)}…)`);
    }
  }
}
