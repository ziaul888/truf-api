import { createHash, randomUUID } from 'node:crypto';
import { AppError } from '../common/app-error.js';
import type {
  PlatformSubscription,
  Prisma,
} from '../generated/prisma/client.js';
import {
  billingDate,
  billingPeriod,
  billingToday,
} from '../platform/platform-billing-dates.js';
import {
  isRenewableSubscription,
  isTrialRenewalSubscription,
  issueRenewal,
} from '../platform/platform-subscription-writes.js';
import type { OwnerRenewal } from './owner-billing.schemas.js';

type RenewalSubscription = Pick<
  PlatformSubscription,
  | 'id'
  | 'interval'
  | 'amount'
  | 'creditBalance'
  | 'currency'
  | 'anchorDate'
  | 'paidThrough'
  | 'trialEndsOn'
  | 'status'
  | 'cancelAtPeriodEnd'
>;

export async function ownerRenewalQuote(
  tx: Prisma.TransactionClient,
  sub: RenewalSubscription,
) {
  if (!isRenewableSubscription(sub)) return null;
  // A trial never renews through the owner endpoint. Trial plans are
  // always free (amount 0, enforced by the billing CHECKs), so a period-0
  // renewal invoice would be ৳0 with no credit behind it: either it
  // auto-settles and extends free access indefinitely, or the insert fails
  // the invoice CHECK (amount > 0 or creditApplied > 0). The owner route
  // from a trial to paid is a plan change to Pro, never a free renewal.
  if (isTrialRenewalSubscription(sub)) return null;
  const previous = await tx.platformInvoice.findFirst({
    where: { subscriptionId: sub.id, status: { in: ['issued', 'paid'] } },
    orderBy: { periodIndex: 'desc' },
    select: { status: true, periodIndex: true },
  });
  if (previous?.status === 'paid') {
    const periodIndex = previous.periodIndex + 1;
    const period = billingPeriod(sub.anchorDate, sub.interval, periodIndex);
    if (period.start.getTime() !== sub.paidThrough?.getTime()) return null;
    return renewalQuote(sub, periodIndex);
  }
  return null;
}

function renewalQuote(sub: RenewalSubscription, periodIndex: number) {
  const period = billingPeriod(sub.anchorDate, sub.interval, periodIndex);
  const today = billingToday();
  const creditApplied = Math.min(sub.amount, sub.creditBalance);
  return {
    subscriptionId: sub.id,
    periodIndex,
    periodStart: billingDate(period.start),
    periodEnd: billingDate(period.end),
    dueOn: billingDate(period.start > today ? period.start : today),
    amount: sub.amount - creditApplied,
    ...(creditApplied > 0 && { creditApplied }),
    currency: sub.currency,
  };
}

export async function renewOwnerSubscription(
  tx: Prisma.TransactionClient,
  sub: RenewalSubscription | null,
  actorId: string,
  input: OwnerRenewal,
) {
  if (
    !sub ||
    sub.id !== input.subscriptionId ||
    !isRenewableSubscription(sub) ||
    isTrialRenewalSubscription(sub)
  )
    throw renewalUnavailable();
  const existing = await tx.platformInvoice.findUnique({
    where: {
      subscriptionId_periodIndex: {
        subscriptionId: sub.id,
        periodIndex: input.periodIndex,
      },
    },
  });
  if (existing) {
    if (existing.status === 'void') throw renewalUnavailable();
    return existing;
  }
  const quote = await ownerRenewalQuote(tx, sub);
  if (quote?.periodIndex !== input.periodIndex) throw renewalUnavailable();
  const result = await issueRenewal(tx, sub.id, { dueOn: quote.dueOn });
  await tx.platformAuditEvent.create({
    data: {
      requestId: randomUUID(),
      actorId,
      tenantId: result.tenantId,
      action: 'invoice_issued',
      targetId: result.targetId,
      inputHash: createHash('sha256')
        .update(JSON.stringify(input))
        .digest('hex'),
      details: { ...result.details, source: 'owner_dashboard' },
    },
  });
  return tx.platformInvoice.findUniqueOrThrow({
    where: { id: result.targetId },
  });
}

function renewalUnavailable() {
  return new AppError(
    'This renewal is no longer available. Refresh your subscription and try again.',
    409,
    'SUBSCRIPTION_NOT_RENEWABLE',
  );
}
