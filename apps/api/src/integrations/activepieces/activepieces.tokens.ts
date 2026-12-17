import type { ActivepiecesConfig } from './activepieces.config';

/**
 * Injection tokens for the integration boundary.
 *
 * They live in their own file so that a service can import a token without importing the module
 * that provides it. A service that imports `activepieces.module` to reach `ACTIVEPIECES_CONFIG`
 * would make the module and its own providers mutually dependent, and a cycle in the DI graph is the
 * kind of defect that only shows up as an opaque startup abort.
 */
export const ACTIVEPIECES_CONFIG = Symbol('ACTIVEPIECES_CONFIG');
export const ACTIVEPIECES_LICENCE_CONFIRMED = Symbol('ACTIVEPIECES_LICENCE_CONFIRMED');
export const ACTIVEPIECES_ADAPTER = Symbol('ACTIVEPIECES_ADAPTER');

/**
 * The vendor configuration as resolved at startup.
 *
 * `licenceConfirmed` is the *decision* `readAutomationCapability` reached from the entitlement
 * register, not a second reading of the same variables. Passing the decision alongside the config is
 * deliberate: a capability gate that re-derives its own answer can disagree with the boot-time one.
 */
export interface ActivepiecesResolvedConfig {
  readonly config: ActivepiecesConfig;
  readonly licenceConfirmed: boolean;
}
