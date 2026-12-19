import { Module } from '@nestjs/common';
import { AuditModule } from '../../audit/audit.module';
import { AuthModule } from '../../auth/auth.module';
import { AuthorizationModule } from '../../authorization/authorization.module';
import { DatabaseModule } from '../../database/database.module';
import { PlanAdminController } from './plan-admin.controller';
import { PlanCatalogService } from './plan-catalog.service';
import { PlanCustomerController } from './plan-customer.controller';

/** The plan catalogue: service plus staff and customer routes. Not yet imported by `AppModule`. */
@Module({
  imports: [DatabaseModule, AuditModule, AuthModule, AuthorizationModule],
  controllers: [PlanAdminController, PlanCustomerController],
  providers: [PlanCatalogService],
  exports: [PlanCatalogService],
})
export class BillingCatalogModule {}
