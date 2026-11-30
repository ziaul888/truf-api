import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '../auth/auth.guard.js';
import type { AuthedRequest } from '../auth/auth.types.js';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe.js';
import { IdParamSchema, type IdParam } from '../common/schemas.js';
import {
  CurrentCustomer,
  CustomerAuthGuard,
} from '../customer-auth/customer-auth.guard.js';
import type { CustomerSession } from '../customer-auth/customer-auth.types.js';
import { OwnerOriginGuard } from '../owner/owner-origin.guard.js';
import { PushActionSchema, type PushAction } from './web-push.schemas.js';
import { WebPushService } from './web-push.service.js';

@Controller(['admin/push', 'owner/admin/push'])
@UseGuards(AuthGuard, OwnerOriginGuard)
export class StaffWebPushController {
  constructor(private readonly push: WebPushService) {}

  @Get()
  config() {
    return this.push.config();
  }

  @Post()
  @HttpCode(200)
  action(
    @Req() req: AuthedRequest,
    @Body(new ZodValidationPipe(PushActionSchema)) input: PushAction,
  ) {
    return this.push.staffAction(
      req.user!.id,
      req.operator?.user.tenant.id ?? '',
      input,
    );
  }
}

@Controller('customer/push')
@UseGuards(CustomerAuthGuard, OwnerOriginGuard)
export class CustomerWebPushController {
  constructor(private readonly push: WebPushService) {}

  @Get()
  config() {
    return this.push.config();
  }

  @Post()
  @HttpCode(200)
  action(
    @CurrentCustomer() customer: CustomerSession,
    @Body(new ZodValidationPipe(PushActionSchema)) input: PushAction,
  ) {
    return this.push.customerAction(customer, input);
  }

  @Get('booking/:id')
  booking(
    @CurrentCustomer() customer: CustomerSession,
    @Param(new ZodValidationPipe(IdParamSchema)) { id }: IdParam,
  ) {
    return this.push.customerBookingLink(customer, id);
  }
}
