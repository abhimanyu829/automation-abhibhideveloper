import { Module } from '@nestjs/common';
import { formatConfigurationIssues } from '../../config/parse-env';
import { readAutomationCapability } from '../../tenancy/automation-capability';
import { ActivepiecesAdapter } from './activepieces.adapter';
import {
  parseActivepiecesEnvironment,
  type ActivepiecesConfig,
} from './activepieces.config';

/**
 * Injection tokens for the integration boundary.
 *
 * Debt-free rule: only this module holds an adapter instance. Any other module that wants
 * Activepieces behaviour injects {@link ACTIVEPIECES_ADAPTER} and the capability registry, never a
 * transport and never a URL.
 */
export const ACTIVEPIECES_CONFIG = Symbol('ACTIVEPIECES_CONFIG');
export const ACTIVEPIECES_LICENCE_CONFIRMED = Symbol('ACTIVEPIECES_LICENCE_CONFIRMED');
export const ACTIVEPIECES_ADAPTER = Symbol('ACTIVEPIECES_ADAPTER');

/**
 * Parses configuration at startup and refuses to boot on a problem.
 *
 * The refusal is deliberate. A misconfigured Activepieces integration that boots silently presents
 * a broken capability as available; failing at startup turns that into an operator error with the
 * variable named (§21 "Validate configuration at startup").
 */
export function buildActivepiecesConfig(
  env: Readonly<Record<string, string | undefined>>,
): { config: ActivepiecesConfig; licenceConfirmed: boolean } {
  const { config, issues } = parseActivepiecesEnvironment(env);
  if (issues.length > 0) {
    throw new Error(formatConfigurationIssues(issues));
  }
  const decision = readAutomationCapability((name) => env[name]);
  return { config, licenceConfirmed: decision.enabled };
}

@Module({
  providers: [
    {
      provide: ACTIVEPIECES_CONFIG,
      useFactory: (): { config: ActivepiecesConfig; licenceConfirmed: boolean } =>
        buildActivepiecesConfig(process.env),
    },
    {
      provide: ACTIVEPIECES_ADAPTER,
      inject: [ACTIVEPIECES_CONFIG],
      useFactory: (resolved: { config: ActivepiecesConfig; licenceConfirmed: boolean }): ActivepiecesAdapter =>
        new ActivepiecesAdapter({
          config: resolved.config,
          licenceConfirmed: resolved.licenceConfirmed,
        }),
    },
  ],
  exports: [ACTIVEPIECES_CONFIG, ACTIVEPIECES_ADAPTER],
})
export class ActivepiecesModule {}
