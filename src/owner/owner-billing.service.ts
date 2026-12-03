import { Injectable } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { OwnerSession } from './owner-session.js';
import { requireOwner } from './owner-access.js';
import { ownerTransaction } from './owner-transaction.js';
import type {
  OwnerPlanChange,
  OwnerPlanQuote,
  OwnerRenewal,
} from './owner-billing.schemas.js';
import {
  canChangePlan,
  quotePlanChange,
  submitPlanChange,
} from './owner-plan-change.js';
import {
  ownerRenewalQuote,
  renewOwnerSubscription,
} from './owner-billing-renewal.js';
import {
  billingDate,
  billingToday,
  subscriptionState,
} from '../platform/platform-billing-dates.js';
const subscriptionSelect = {
  id: true,
  tenantId: true,
  planName: true,
  planVersionId: true,
  planVersion: { select: { planId: true, features: true } },
  interval: true,
  currency: true,
  amount: true,
  creditBalance: true,
  anchorDate: true,
  paidThrough: true,
  trialEndsOn: true,
  status: true,
  cancelAtPeriodEnd: true,
} as const;
const invoiceSelect = {
  id: true,
  number: true,
  subscriptionId: true,
  changeVersionId: true,
  creditApplied: true,
  planName: true,
  amount: true,
  currency: true,
  interval: true,
  periodStart: true,
  periodEnd: true,
  dueOn: true,
  status: true,
  createdAt: true,
} as const;
@Injectable()
export class OwnerBillingService {
  constructor(private readonly db: PrismaService) {}
  read(session: OwnerSession) {
    return ownerTransaction(this.db, async (tx) => {
      const context = await requireOwner(tx, session),
        tenantId = context.user.tenant.id;
      const sub = await currentSubscription(tx, tenantId);
      const invoices = await tx.platformInvoice.findMany({
        where: { tenantId },
        select: invoiceSelect,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 12,
      });
      return {
        subscription: sub ? subscriptionDto(sub) : null,
        invoices: invoices.map(invoiceDto),
        renewal: sub ? await ownerRenewalQuote(tx, sub) : null,
      };
    });
  }
  renew(session: OwnerSession, input: OwnerRenewal) {
    return ownerTransaction(this.db, async (tx) => {
      const { user } = await requireOwner(tx, session);
      const sub = await currentSubscription(tx, user.tenant.id);
      const invoice = await renewOwnerSubscription(tx, sub, user.id, input);
      return invoiceDto(invoice);
    });
  }
  quotePlanChange(session: OwnerSession, input: OwnerPlanQuote) {
    return ownerTransaction(this.db, async (tx) => {
      const { user } = await requireOwner(tx, session);
      return quotePlanChange(
        tx,
        await currentSubscription(tx, user.tenant.id),
        input,
      );
    });
  }
  changePlan(session: OwnerSession, input: OwnerPlanChange) {
    return ownerTransaction(this.db, async (tx) => {
      const { user } = await requireOwner(tx, session);
      const sub = await currentSubscription(tx, user.tenant.id);
      return invoiceDto(
        await submitPlanChange(tx, sub, user.tenant.id, user.id, input),
      );
    });
  }
}

function currentSubscription(tx: Prisma.TransactionClient, tenantId: string) {
  return tx.platformSubscription.findFirst({
    where: { tenantId },
    select: subscriptionSelect,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
}

function subscriptionDto(
  sub: Prisma.PlatformSubscriptionGetPayload<{
    select: typeof subscriptionSelect;
  }>,
) {
  return {
    id: sub.id,
    planId: sub.planVersion.planId,
    features: sub.planVersion.features,
    planName: sub.planName,
    interval: sub.interval,
    amount: sub.amount,
    creditBalance: sub.creditBalance,
    canChangePlan: canChangePlan(sub),
    currency: sub.currency,
    startDate: billingDate(sub.anchorDate),
    paidThrough: sub.paidThrough ? billingDate(sub.paidThrough) : null,
    trialEndsOn: sub.trialEndsOn ? billingDate(sub.trialEndsOn) : null,
    status: subscriptionState(sub),
    cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
  };
}
function invoiceDto(
  row: Prisma.PlatformInvoiceGetPayload<{ select: typeof invoiceSelect }>,
) {
  return {
    id: row.id,
    number: row.number,
    subscriptionId: row.subscriptionId,
    planName: row.planName,
    interval: row.interval,
    amount: row.amount,
    creditApplied: row.creditApplied,
    planChange: !!row.changeVersionId,
    currency: row.currency,
    periodStart: billingDate(row.periodStart),
    periodEnd: billingDate(row.periodEnd),
    dueOn: billingDate(row.dueOn),
    createdAt: row.createdAt.toISOString(),
    status:
      row.status === 'issued' && row.dueOn < billingToday()
        ? 'overdue'
        : row.status,
  };
}
