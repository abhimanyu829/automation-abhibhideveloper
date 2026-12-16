import { Module } from '@nestjs/common';
import { AuditService } from './audit.service';

/**
 * Audit wiring.
 *
 * Progressively trusted, with no caching layer: every read of this module is a database
 * read, because the record is the source of truth for what happened.
 */
@Module({
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
