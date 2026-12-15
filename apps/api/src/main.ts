/**
 * Process entry point.
 *
 * Deliberately thin: everything testable lives in `bootstrap.ts`. This file only
 * loads local environment files, reports configuration failures with a safe
 * message, and installs signal handlers.
 */
import { createApplication, installShutdownHandlers, startApplication } from './bootstrap';
import { ConfigurationError } from './config/parse-env';
import { loadEnvironmentFiles } from './config/load-env';

/** Conventional exit code for a configuration error (sysexits.h EX_CONFIG). */
const EXIT_CONFIG_ERROR = 78;
const EXIT_STARTUP_ERROR = 1;

async function main(): Promise<void> {
  const loadedEnvFiles = loadEnvironmentFiles();

  let created;
  try {
    created = await createApplication({ env: process.env });
  } catch (error) {
    if (error instanceof ConfigurationError) {
      // Safe to print: the message names variables, never their values.
      process.stderr.write(`${error.message}\n`);
      process.exitCode = EXIT_CONFIG_ERROR;
      return;
    }
    process.stderr.write(
      `Failed to start API: ${error instanceof Error ? error.message : 'unknown error'}\n`,
    );
    process.exitCode = EXIT_STARTUP_ERROR;
    return;
  }

  created.logger.info(
    { loadedEnvFileCount: loadedEnvFiles.length },
    loadedEnvFiles.length > 0
      ? 'Loaded local environment files'
      : 'No local environment files loaded',
  );

  installShutdownHandlers(created);
  await startApplication(created);
}

void main().catch((error: unknown) => {
  process.stderr.write(
    `Unhandled startup failure: ${error instanceof Error ? error.message : 'unknown error'}\n`,
  );
  process.exit(EXIT_STARTUP_ERROR);
});
