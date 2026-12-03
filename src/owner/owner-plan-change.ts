import { createHash } from 'node:crypto';
import { AppError } from '../common/app-error.js';
import type { PlatformSubscription } from '../generated/prisma/client.js';
import {
  billingDate,
  billingPeriod,
  billingToday,
} from '../platform/platform-billing-dates.js';
import { settleSubscriptionInvoice } from '../platform/platform-billing-settlement.js';
import type { PlatformTx } from '../platform/platform-command.js';
import { newInvoiceNumber } from '../platform/platform-invoice-builder.js';
import { availablePlan } from '../platform/platform-subscription-writes.js';
import type {
  OwnerPlanChange,
  OwnerPlanQuote,
} from './owner-billing.schemas.js';

const DAY_MS = 86_400_000;
type CurrentPlan = Pick<
  PlatformSubscription,
  | 'id'
  | 'tenantId'
  | 'status'
  | 'cancelAtPeriodEnd'
  | 'paidThrough'
  | 'trialEndsOn'
  | 'planVersionId'
  | 'interval'
  | 'creditBalance'
>;

export function canChangePlan(sub: CurrentPlan) {
  return (
    sub.status === 'active' &&
    !sub.cancelAtPeriodEnd &&
    !!(sub.paidThrough || sub.trialEndsOn)
  );
}

async function unusedCredit(tx: PlatformTx, sub: CurrentPlan, today: Date) {
  const periods = await tx.platformInvoice.findMany({
    where: { subscriptionId: sub.id, status: 'paid', periodEnd: { gt: today } },
    select: {
      periodStart: true,
      periodEnd: true,
      amount: true,
      creditApplied: true,
    },
  });
  return periods.reduce((credit, invoice) => {
    const start = invoice.periodStart.getTime();
    const end = invoice.periodEnd.getTime();
    const remainingDays = (end - Math.max(start, today.getTime())) / DAY_MS;
    const totalDays = (end - start) / DAY_MS;
    return (
      credit +
      Math.floor(
        ((invoice.amount + invoice.creditApplied) * remainingDays) / totalDays,
      )
    );
  }, sub.creditBalance);
}

export async function quotePlanChange(
  tx: PlatformTx,
  sub: CurrentPlan | null,
  input: OwnerPlanQuote,
) {
  if (!sub || sub.id !== input.subscriptionId || !canChangePlan(sub))
    throw planChangeUnavailable();
  const currentInvoice = await tx.platformInvoice.findFirst({
    where: { subscriptionId: sub.id, status: 'issued' },
    select: { id: true },
  });
  if (currentInvoice)
    throw new AppError(
      'Resolve the open invoice before changing plans',
      409,
      'OPEN_INVOICE_EXISTS',
    );
  const version = await availablePlan(tx, input.planId);
  if (
    version.trialDays ||
    (version.id === sub.planVersionId && input.interval === sub.interval)
  )
    throw new AppError(
      'Choose a different paid plan or billing cycle',
      400,
      'PLAN_NOT_AVAILABLE',
    );
  const price =
    input.interval === 'monthly' ? version.monthlyAmount : version.yearlyAmount;
  const today = billingToday();
  const credit = await unusedCredit(tx, sub, today);
  if (credit > 2_147_483_647) throw planChangeUnavailable();
  return {
    subscriptionId: sub.id,
    planId: input.planId,
    versionId: version.id,
    planName: version.plan.name,
    interval: input.interval,
    price,
    credit,
    creditApplied: Math.min(credit, price),
    amount: Math.max(0, price - credit),
    currency: version.currency,
    quotedOn: billingDate(today),
  };
}

type Quote = Awaited<ReturnType<typeof quotePlanChange>>;

async function issueChangeInvoice(
  tx: PlatformTx,
  tenantId: string,
  quote: Quote,
) {
  const latest = await tx.platformInvoice.findFirst({
    where: {
      subscriptionId: quote.subscriptionId,
      changeVersionId: { not: null },
    },
    orderBy: { periodIndex: 'asc' },
    select: { periodIndex: true },
  });
  const period = billingPeriod(new Date(quote.quotedOn), quote.interval, 0);
  return tx.platformInvoice.create({
    data: {
      number: newInvoiceNumber(),
      tenantId,
      subscriptionId: quote.subscriptionId,
      // Keep change invoices clear of the original agreement's renewal periods.
      periodIndex: latest ? latest.periodIndex - 1 : 2_147_483_647,
      planName: quote.planName,
      interval: quote.interval,
      currency: quote.currency,
      periodStart: period.start,
      periodEnd: period.end,
      dueOn: period.start,
      amount: quote.amount,
      creditApplied: quote.creditApplied,
      changeCredit: quote.credit,
      changeVersionId: quote.versionId,
      status: quote.amount > 0 ? 'issued' : 'paid',
    },
  });
}

export async function submitPlanChange(
  tx: PlatformTx,
  sub: CurrentPlan | null,
  tenantId: string,
  actorId: string,
  input: OwnerPlanChange,
) {
  const inputHash = createHash('sha256')
    .update(JSON.stringify(input))
    .digest('hex');
  const previous = await tx.platformAuditEvent.findUnique({
    where: { requestId: input.requestId },
  });
  if (previous) {
    if (
      previous.actorId !== actorId ||
      previous.tenantId !== tenantId ||
      previous.inputHash !== inputHash ||
      previous.action !== 'invoice_issued'
    )
      throw new AppError(
        'This request has already been used',
        409,
        'IDEMPOTENCY_CONFLICT',
      );
    return tx.platformInvoice.findUniqueOrThrow({
      where: { id: previous.targetId },
    });
  }
  const quote = await quotePlanChange(tx, sub, input);
  if (
    quote.versionId !== input.versionId ||
    quote.price !== input.price ||
    quote.credit !== input.credit
  )
    throw new AppError(
      'The price or credit changed. Review the updated quote.',
      409,
      'PLAN_CHANGE_QUOTE_CHANGED',
    );
  const invoice = await issueChangeInvoice(tx, tenantId, quote);
  const result =
    invoice.status === 'paid'
      ? await settleSubscriptionInvoice(tx, invoice)
      : invoice;
  await tx.platformAuditEvent.create({
    data: {
      requestId: input.requestId,
      actorId,
      tenantId,
      action: 'invoice_issued',
      targetId: invoice.id,
      inputHash,
      details: {
        source: 'owner_plan_change',
        subscriptionId: quote.subscriptionId,
        planId: quote.planId,
        amount: quote.amount,
        creditApplied: quote.creditApplied,
      },
    },
  });
  return result;
}

function planChangeUnavailable() {
  return new AppError(
    'This subscription is not eligible for a plan change',
    409,
    'PLAN_CHANGE_UNAVAILABLE',
  );
}
