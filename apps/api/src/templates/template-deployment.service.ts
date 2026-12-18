import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { TemplateDeploymentPreflightResponse } from '@saas/contracts';
import type { capabilityMap } from '../integrations/activepieces/activepieces.capabilities';
import {
  TEMPLATE_CAPABILITY_SOURCE,
  type TemplateCapabilitySource,
} from './template-capability-source';

/**
 * The honest deployment answer.
 *
 * What this service does *not* do, and why
 * ----------------------------------------
 * It does not import a template. It does not create a deployment record, a queued job, or a
 * "pending" state, because none of those would be true: phase 5 established that this deployment has
 * no licence, no project provisioning, and no flow-creation operation, and activation is blocked by
 * the Phase 3 ingress gate. A marketplace that displayed "deploying…" here would be lying with extra
 * steps.
 *
 * What it does instead is answer the one question a customer can act on — *can I use this here?* —
 * from the live capability registry, and name the blocked capabilities so the UI can explain itself
 * rather than imply the feature is coming.
 *
 * Reading order matters. The capability states are the facts; the message is derived from them, so a
 * change in the registry changes the answer without anyone editing prose.
 */
@Injectable()
export class TemplateDeploymentService {
  constructor(
    @Inject(TEMPLATE_CAPABILITY_SOURCE)
    private readonly source: TemplateCapabilitySource,
  ) {}

  static evaluate(
    capabilities: ReturnType<typeof capabilityMap>,
  ): TemplateDeploymentPreflightResponse {
    const blocked: TemplateDeploymentPreflightResponse['blockedCapabilities'] = [];

    // Importing a template needs, in order: a licence that permits the API surface, a project to put
    // the flow in, an operation that creates a flow, and an environment where the resulting flow
    // could actually run. Any missing link makes deployment impossible, so every missing link is
    // named rather than only the first.
    if (capabilities['project_provisioning']?.state === 'LICENSE_GATED') {
      blocked.push('LICENCE');
    }
    if (capabilities['project_provisioning']?.state !== 'AVAILABLE') {
      blocked.push('PROJECT_PROVISIONING');
    }
    if (capabilities['flow_authoring']?.state !== 'AVAILABLE') {
      blocked.push('WORKFLOW_IMPORT');
    }
    if (capabilities['activation']?.state !== 'AVAILABLE') {
      blocked.push('ACTIVATION_INGRESS');
    }

    if (blocked.length === 0) {
      return {
        ready: true,
        code: null,
        blockedCapabilities: [],
        message: 'Template deployment is available in this environment.',
      };
    }

    return {
      ready: false,
      code: 'TEMPLATE_DEPLOYMENT_UNAVAILABLE',
      blockedCapabilities: blocked,
      message:
        'Template deployment is not enabled in this environment yet. The template can be reviewed ' +
        'and downloaded for reference, but it cannot be installed into a workspace.',
    };
  }

  /** The preflight for this deployment. */
  preflight(): TemplateDeploymentPreflightResponse {
    return TemplateDeploymentService.evaluate(this.source.capabilities());
  }
}

/**
 * Verifies a stored package's bytes against the digest recorded for it (`TPL-23`).
 *
 * Kept next to the deployment service because both answer "is what we have what we think we have",
 * and because the digest is the only integrity fact the marketplace stores.
 */
export function digestOf(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
