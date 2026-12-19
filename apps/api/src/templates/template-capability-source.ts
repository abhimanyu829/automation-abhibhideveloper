import { Inject, Injectable } from '@nestjs/common';
import {
  buildCapabilityRegistry,
  capabilityMap,
} from '../integrations/activepieces/activepieces.capabilities';
import {
  ACTIVEPIECES_CONFIG,
  ACTIVEPIECES_LICENCE_CONFIRMED,
} from '../integrations/activepieces/activepieces.tokens';
import type { ActivepiecesConfig } from '../integrations/activepieces/activepieces.config';

/**
 * Where the deployment preflight gets its answers.
 *
 * This is an injection point rather than a direct call into the Phase 5 registry for one reason the
 * brief makes explicit (§12.4, `TPL-30`): the preflight must reflect the registry, not a snapshot of
 * it taken when this file was written. A test can therefore provide a source that reports every
 * capability as available and observe the preflight answer change, which is the only way to prove
 * the answer is computed.
 */
export const TEMPLATE_CAPABILITY_SOURCE = Symbol('TEMPLATE_CAPABILITY_SOURCE');

export interface TemplateCapabilitySource {
  /** The Phase 5 capability registry as it stands for this build. Pure, no I/O. */
  readonly capabilities: () => ReturnType<typeof capabilityMap>;
}

/** The production source: the same registry Phase 5 serves from its status route. */
@Injectable()
export class ActivepiecesCapabilitySource implements TemplateCapabilitySource {
  constructor(
    @Inject(ACTIVEPIECES_CONFIG) private readonly config: ActivepiecesConfig,
    @Inject(ACTIVEPIECES_LICENCE_CONFIRMED) private readonly licenceConfirmed: boolean,
  ) {}

  capabilities(): ReturnType<typeof capabilityMap> {
    return capabilityMap(
      buildCapabilityRegistry({ config: this.config, licenceConfirmed: this.licenceConfirmed }),
    );
  }
}
