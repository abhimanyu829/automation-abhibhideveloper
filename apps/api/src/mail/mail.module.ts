import { Global, Module } from '@nestjs/common';
import { MailService } from './mail.service';

/**
 * Provides the `EmailSender` port.
 *
 * Global for the same reason the database and storage modules are: identity and
 * tenancy modules send mail without importing the delivery stack, and the service holds
 * no per-request state.
 */
@Global()
@Module({
  providers: [MailService],
  exports: [MailService],
})
export class MailModule {}
