import { Global, Module } from '@nestjs/common';
import { AlertService } from './alert.service';

/** Makes the alert service available to health, HTTP metrics and rate limiting without imports. */
@Global()
@Module({
  providers: [AlertService],
  exports: [AlertService],
})
export class AlertModule {}
