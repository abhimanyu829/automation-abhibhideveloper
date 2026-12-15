import type { Logger as PinoLogger } from 'pino';
import type { LoggerService } from '@nestjs/common';
import { toSerializableError } from './create-logger';

/** Upper bound on a serialized non-string message, so one log line stays bounded. */
const MAX_MESSAGE_LENGTH = 2000;

/**
 * Bridges NestJS's `LoggerService` interface onto the pino root logger so that
 * framework logs (route mapping, lifecycle, exceptions) use the same structured
 * pipeline and redaction rules as application logs.
 *
 * Nest sometimes logs non-string values (objects, errors). Those are serialized
 * and truncated rather than replaced by a placeholder, because a placeholder
 * throws away the only diagnostic the log line existed to carry.
 */
export class NestPinoLogger implements LoggerService {
  constructor(private readonly logger: PinoLogger) {}

  log(message: unknown, ...optionalParams: unknown[]): void {
    this.logger.info({ params: optionalParams.map(normalize) }, this.asMessage(message));
  }

  error(message: unknown, ...optionalParams: unknown[]): void {
    this.logger.error({ params: optionalParams.map(normalize) }, this.asMessage(message));
  }

  warn(message: unknown, ...optionalParams: unknown[]): void {
    this.logger.warn({ params: optionalParams.map(normalize) }, this.asMessage(message));
  }

  debug(message: unknown, ...optionalParams: unknown[]): void {
    this.logger.debug({ params: optionalParams.map(normalize) }, this.asMessage(message));
  }

  verbose(message: unknown, ...optionalParams: unknown[]): void {
    this.logger.trace({ params: optionalParams.map(normalize) }, this.asMessage(message));
  }

  fatal(message: unknown, ...optionalParams: unknown[]): void {
    this.logger.fatal({ params: optionalParams.map(normalize) }, this.asMessage(message));
  }

  /** Converts any logged value into a bounded single-line string. */
  private asMessage(message: unknown): string {
    if (typeof message === 'string') {
      return message.length > MAX_MESSAGE_LENGTH
        ? `${message.slice(0, MAX_MESSAGE_LENGTH)}…`
        : message;
    }
    if (message instanceof Error) {
      return `${message.name}: ${message.message}`.slice(0, MAX_MESSAGE_LENGTH);
    }
    try {
      const serialized = JSON.stringify(message);
      if (serialized === undefined) {
        return String(message);
      }
      return serialized.length > MAX_MESSAGE_LENGTH
        ? `${serialized.slice(0, MAX_MESSAGE_LENGTH)}…`
        : serialized;
    } catch {
      return '[unserializable log message]';
    }
  }
}

function normalize(value: unknown): unknown {
  return value instanceof Error ? toSerializableError(value) : value;
}
