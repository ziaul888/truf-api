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
import type { Request } from 'express';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe.js';
import { IdParamSchema, type IdParam } from '../common/schemas.js';
import { CustomerAuthService } from '../customer-auth/customer-auth.service.js';
import type { CustomerSession } from '../customer-auth/customer-auth.types.js';
import { OwnerOriginGuard } from '../owner/owner-origin.guard.js';
import {
  PushActionSchema,
  type PushAction,
} from '../web-push/web-push.schemas.js';
import { WebPushService } from '../web-push/web-push.service.js';
import { TURF_CUSTOMER_COOKIE } from './tenant-customer.controller.js';
import { TenantPortalService } from './tenant-portal.service.js';

@Controller('turfs/:slug/customer/push')
@UseGuards(OwnerOriginGuard)
export class TenantWebPushController {
  constructor(
    private readonly portal: TenantPortalService,
    private readonly auth: CustomerAuthService,
    private readonly push: WebPushService,
  ) {}

  @Get()
  config(@Param('slug') slug: string, @Req() req: Request) {
    return this.run(slug, req, () => this.push.config());
  }

  @Post()
  @HttpCode(200)
  action(
    @Param('slug') slug: string,
    @Req() req: Request,
    @Body(new ZodValidationPipe(PushActionSchema)) input: PushAction,
  ) {
    return this.run(slug, req, (customer) =>
      this.push.customerAction(customer, input),
    );
  }

  @Get('booking/:id')
  booking(
    @Param('slug') slug: string,
    @Req() req: Request,
    @Param(new ZodValidationPipe(IdParamSchema)) { id }: IdParam,
  ) {
    return this.run(slug, req, (customer) =>
      this.push.customerBookingLink(customer, id),
    );
  }

  private run<T>(
    slug: string,
    req: Request,
    work: (customer: CustomerSession) => T,
  ) {
    return this.portal.run(slug, async () =>
      work(await this.auth.authenticate(req.cookies?.[TURF_CUSTOMER_COOKIE])),
    );
  }
}
