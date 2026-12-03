import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe.js';
import { OwnerGuard, CurrentOwner } from './owner.guard.js';
import { OwnerOriginGuard } from './owner-origin.guard.js';
import type { OwnerContext } from './owner-session.js';
import { OwnerBillingService } from './owner-billing.service.js';
import {
  OwnerRenewalSchema,
  OwnerPlanQuoteSchema,
  OwnerPlanChangeSchema,
  type OwnerRenewal,
  type OwnerPlanQuote,
  type OwnerPlanChange,
} from './owner-billing.schemas.js';
@Controller('owner')
@UseGuards(OwnerGuard)
export class OwnerBillingController {
  constructor(private readonly billing: OwnerBillingService) {}
  @Get('billing') billingAccount(@CurrentOwner() owner: OwnerContext) {
    return this.billing.read(owner.session);
  }
  @Post('billing/renewal-invoice')
  @UseGuards(OwnerOriginGuard)
  @HttpCode(200)
  renew(
    @CurrentOwner() owner: OwnerContext,
    @Body(new ZodValidationPipe(OwnerRenewalSchema)) input: OwnerRenewal,
  ) {
    return this.billing.renew(owner.session, input);
  }
  @Post('billing/plan-change/quote')
  @UseGuards(OwnerOriginGuard)
  @HttpCode(200)
  quotePlanChange(
    @CurrentOwner() owner: OwnerContext,
    @Body(new ZodValidationPipe(OwnerPlanQuoteSchema)) input: OwnerPlanQuote,
  ) {
    return this.billing.quotePlanChange(owner.session, input);
  }
  @Post('billing/plan-change')
  @UseGuards(OwnerOriginGuard)
  @HttpCode(200)
  changePlan(
    @CurrentOwner() owner: OwnerContext,
    @Body(new ZodValidationPipe(OwnerPlanChangeSchema)) input: OwnerPlanChange,
  ) {
    return this.billing.changePlan(owner.session, input);
  }
}
