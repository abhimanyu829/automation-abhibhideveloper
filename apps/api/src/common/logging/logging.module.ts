import { Global, Module, type Provider } from '@nestjs/common';
import type { Logger } from 'pino';

/** Injection token for the process-wide pino logger. */
export const ROOT_LOGGER = Symbol('ROOT_LOGGER');

/**
 * Makes the single root logger injectable everywhere.
 *
 * Registered as a global module so infrastructure services can obtain a child
 * logger without importing the whole logging stack, and so tests can inject a
 * logger that writes to an in-memory destination.
 */
@Global()
@Module({})
export class LoggingModule {
  static forRoot(logger: Logger): {
    module: typeof LoggingModule;
    global: true;
    providers: Provider[];
    exports: symbol[];
  } {
    return {
      module: LoggingModule,
      global: true,
      providers: [{ provide: ROOT_LOGGER, useValue: logger }],
      exports: [ROOT_LOGGER],
    };
  }
}
