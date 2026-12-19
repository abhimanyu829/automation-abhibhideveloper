import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AuthorizationModule } from '../authorization/authorization.module';
import { DatabaseModule } from '../database/database.module';
import { EntitlementsModule } from '../entitlements/entitlements.module';
import { QuotaModule } from './quota.module';
import { AdminUsageController, UsageController } from './usage.controller';
import { UsageQueryService } from './usage-query.service';

/** Usage summaries for customers and platform staff. Reads existing sources only. */
@Module({
  imports: [DatabaseModule, AuthModule, AuthorizationModule, EntitlementsModule, QuotaModule],
  controllers: [UsageController, AdminUsageController],
  providers: [UsageQueryService],
  exports: [UsageQueryService, QuotaModule],
})
export class UsageModule {}
