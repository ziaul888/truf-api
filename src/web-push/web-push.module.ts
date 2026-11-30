import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { CustomerAuthModule } from '../customer-auth/customer-auth.module.js';
import {
  CustomerWebPushController,
  StaffWebPushController,
} from './web-push.controller.js';
import { WebPushJobs } from './web-push.jobs.js';
import { WebPushService } from './web-push.service.js';

@Module({
  imports: [AuthModule, CustomerAuthModule],
  controllers: [CustomerWebPushController, StaffWebPushController],
  providers: [WebPushService, WebPushJobs],
  exports: [WebPushService],
})
export class WebPushModule {}
