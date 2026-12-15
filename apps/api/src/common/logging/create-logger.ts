import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';
import type { AppConfig } from '../../config/parse-env';
import { REDACTION_CENSOR, REDACT_PATHS } from './redaction';
import { getRequestId } from './request-context';

export interface CreateLoggerOptions {
  readonly config: Pick<AppConfig, 'serviceName' | 'version' | 'environment' | 'logLevel'>;
  /** Explicit sink. Tests pass an in-memory stream; runtime uses stdout. */
  readonly destination?: DestinationStream;
  /** Force human-readable output. Defaults to on for `development` only. */
  readonly pretty?: boolean;
}

/**
 * Builds the single root logger for the process.
 *
 * Output is structured JSON everywhere except local development, where
 * `pino-pretty` is enabled for readability. Secrets are censored by the shared
 * redaction policy, and the active request id is attached automatically.
 */
export function createLogger(options: CreateLoggerOptions): Logger {
  const { config } = options;
  const pretty = options.pretty ?? config.environment === 'development';

  const settings: LoggerOptions = {
    level: config.logLevel,
    base: {
      service: config.serviceName,
      version: config.version,
      environment: config.environment,
    },
    redact: {
      paths: [...REDACT_PATHS],
      censor: REDACTION_CENSOR,
      remove: false,
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label) => ({ level: label }),
    },
    // Automatically correlate every line with the active request, when present.
    mixin: () => {
      const requestId = getRequestId();
      return requestId === undefined ? {} : { requestId };
    },
  };

  if (options.destination !== undefined) {
    return pino(settings, options.destination);
  }

  if (pretty && config.logLevel !== 'silent') {
    return pino({
      ...settings,
      transport: {
        target: 'pino-pretty',
        options: {
          colorize: true,
          translateTime: 'SYS:HH:MM:ss.l',
          ignore: 'pid,hostname,service,version,environment',
          singleLine: false,
        },
      },
    });
  }

  return pino(settings);
}

/** Sanitizes an unknown thrown value into a log-safe object. */
export function toSerializableError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
    };
  }
  return {
    name: 'UnknownError',
    message: typeof error === 'string' ? error : 'Non-error value thrown',
  };
}
