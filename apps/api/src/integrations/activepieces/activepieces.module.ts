import { Module, type DynamicModule } from '@nestjs/common';
import { AuditModule } from '../../audit/audit.module';
import { AuthModule } from '../../auth/auth.module';
import { AuthorizationModule } from '../../authorization/authorization.module';
import { DatabaseModule } from '../../database/database.module';
import { AutomationBindingService } from '../../tenancy/automation-binding.service';
import { AutomationIdentityService } from '../../tenancy/automation-identity.service';
import { readAutomationCapability } from '../../tenancy/automation-capability';
import { ActivepiecesAdapter } from './activepieces.adapter';
import { parseActivepiecesEnvironment } from './activepieces.config';
import { ActivepiecesController } from './activepieces.controller';
import {
  ActivepiecesEmbedSessionService,
  ACTIVEPIECES_SIGNING_KEY_RESOLVER,
  createDefaultSigningKeyResolver,
} from './activepieces.embed-session.service';
import { ActivepiecesWorkspaceService } from './activepieces.workspace.service';
import { ActivepiecesWorkflowService } from './activepieces.workflow.service';
import { ActivepiecesConnectionsService } from './activepieces.connections.service';
import { AutomationSigningKeyStore } from './activepieces.signing-keys';
import {
  ACTIVEPIECES_ADAPTER,
  ACTIVEPIECES_CONFIG,
  ACTIVEPIECES_LICENCE_CONFIRMED,
  type ActivepiecesResolvedConfig,
} from './activepieces.tokens';

/**
 * The integration boundary.
 *
 * Debt-free rule: only this module holds an adapter instance. Any other module that wants
 * Activepieces behaviour injects {@link ACTIVEPIECES_ADAPTER} and the capability registry, never a
 * transport and never a URL. The tokens themselves live in `activepieces.tokens.ts` so a provider
 * can inject one without importing this module.
 */
export {
  ACTIVEPIECES_ADAPTER,
  ACTIVEPIECES_CONFIG,
  ACTIVEPIECES_LICENCE_CONFIRMED,
  type ActivepiecesResolvedConfig,
} from './activepieces.tokens';

@Module({})
export class ActivepiecesModule {
  /**
   * Registers the adapter graph with configuration parsed from the environment the application
   * already validated.
   *
   * The configuration arrives as a value rather than being read here, because a module that reads
   * `process.env` bypasses startup validation and can be reconfigured at runtime by anything that
   * writes to the process. That would make "the gate is closed" a runtime guess.
   */
  static register(resolved: ActivepiecesResolvedConfig): DynamicModule {
    return {
      module: ActivepiecesModule,
      imports: [AuthModule, AuthorizationModule, AuditModule, DatabaseModule],
      controllers: [ActivepiecesController],
      providers: [
        { provide: ACTIVEPIECES_CONFIG, useValue: resolved },
        { provide: ACTIVEPIECES_LICENCE_CONFIRMED, useValue: resolved.licenceConfirmed },
        {
          provide: ACTIVEPIECES_ADAPTER,
          inject: [ACTIVEPIECES_CONFIG],
          useFactory: (value: ActivepiecesResolvedConfig): ActivepiecesAdapter =>
            new ActivepiecesAdapter({
              config: value.config,
              licenceConfirmed: value.licenceConfirmed,
            }),
        },
        AutomationSigningKeyStore,
        // The class token is an alias for the interface token so that services can inject either;
        // the adapter instance stays single, which is what keeps one gate and one set of credentials.
        { provide: ActivepiecesAdapter, useExisting: ACTIVEPIECES_ADAPTER },
        {
          provide: ACTIVEPIECES_SIGNING_KEY_RESOLVER,
          // A deployment binds its secret-manager resolver by overriding this token; the default
          // reads environment-variable references only, and refuses any reference that is not one.
          useFactory: createDefaultSigningKeyResolver,
        },
        ActivepiecesEmbedSessionService,
        AutomationBindingService,
        AutomationIdentityService,
        ActivepiecesWorkspaceService,
        ActivepiecesWorkflowService,
        ActivepiecesConnectionsService,
      ],
      exports: [
        ACTIVEPIECES_CONFIG,
        ACTIVEPIECES_LICENCE_CONFIRMED,
        ACTIVEPIECES_ADAPTER,
        AutomationSigningKeyStore,
        ACTIVEPIECES_SIGNING_KEY_RESOLVER,
        ActivepiecesEmbedSessionService,
        AutomationBindingService,
        AutomationIdentityService,
        ActivepiecesWorkspaceService,
        ActivepiecesWorkflowService,
        ActivepiecesConnectionsService,
      ],
    };
  }
}

/**
 * Parses the vendor environment, refusing to start on any configuration issue.
 *
 * Called once during bootstrap with the same map the application config was parsed from, so a
 * deployment with a malformed embed origin, a floating SDK version, or a missing secret reference
 * fails before a module or a connection exists rather than at the first embed request.
 */
export function resolveActivepiecesConfig(
  env: Readonly<Record<string, string | undefined>>,
): ActivepiecesResolvedConfig {
  return buildActivepiecesConfig(env);
}

/** Exported for bootstrap and for tests that need the exact validation behaviour. */
export function buildActivepiecesConfig(
  env: Readonly<Record<string, string | undefined>>,
): ActivepiecesResolvedConfig {
  const { config, issues } = parseActivepiecesEnvironment(env);
  if (issues.length > 0) {
    // Names the variable but never its value: an invalid embed origin is a URL an operator pasted,
    // and a signing-key reference is a location in a secret store.
    const summary = issues.map((issue) => `${issue.variable}: ${issue.message}`).join('; ');
    throw new Error(`Invalid Activepieces configuration (${summary})`);
  }
  const decision = readAutomationCapability((name) => env[name]);
  return { config, licenceConfirmed: decision.enabled };
}
