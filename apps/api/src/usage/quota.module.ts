import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { QuotaService } from './quota.service';
/** Lean home of `QuotaService` so the AI runtime can reserve tokens without importing `UsageModule`. */
@Module({
  imports: [DatabaseModule],
  providers: [QuotaService],
  exports: [QuotaService],
})
export class QuotaModule {}
