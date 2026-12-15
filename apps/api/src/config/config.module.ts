import { Injectable, type DynamicModule, type Provider } from '@nestjs/common';
import type { AppConfig } from './parse-env';

/** Injection token for the validated application configuration. */
export const APP_CONFIG = Symbol('APP_CONFIG');

/**
 * Provides the already-validated configuration to the DI graph.
 *
 * The configuration is parsed exactly once during bootstrap (so an invalid
 * environment fails before any module or connection is created) and then
 * injected as an immutable value. Modules must never read `process.env`
 * directly: that would bypass validation and reintroduce stringly typed
 * configuration throughout the codebase.
 */
@Injectable()
export class ConfigService {
  constructor(readonly config: AppConfig) {}

  get environment(): AppConfig['environment'] {
    return this.config.environment;
  }

  get isProductionLike(): boolean {
    return this.config.environment === 'staging' || this.config.environment === 'production';
  }
}

export class PlatformConfigModule {
  static forRoot(config: AppConfig): DynamicModule {
    const providers: Provider[] = [
      { provide: APP_CONFIG, useValue: config },
      {
        provide: ConfigService,
        useFactory: (value: AppConfig) => new ConfigService(value),
        inject: [APP_CONFIG],
      },
    ];

    return {
      module: PlatformConfigModule,
      global: true,
      providers,
      exports: [APP_CONFIG, ConfigService],
    };
  }
}
