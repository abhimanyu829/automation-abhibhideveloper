import { Module } from '@nestjs/common';
import { EntitlementResolver } from './entitlement.resolver';

/**
 * Entitlement resolution. Depends only on `DatabaseService` and `ConfigService`, both provided by
 * global modules, so it imports nothing: not billing, not ai, not a payment provider.
 */
@Module({
  providers: [EntitlementResolver],
  exports: [EntitlementResolver],
})
export class EntitlementsModule {}
