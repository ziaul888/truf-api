import type { PlatformInvoice } from '../generated/prisma/client.js';
import type { PlatformTx } from './platform-command.js';
import { billingPeriod, billingToday } from './platform-billing-dates.js';

export async function settleSubscriptionInvoice(
  tx: PlatformTx,
  invoice: PlatformInvoice,
) {
  if (invoice.changeVersionId)
    return activatePlanChange(tx, invoice, invoice.changeVersionId);
  await tx.platformSubscription.update({
    where: { id: invoice.subscriptionId },
    data: {
      status: 'active',
      paidThrough: invoice.periodEnd,
      trialEndsOn: null,
      creditBalance: { decrement: invoice.creditApplied },
    },
  });
  return invoice;
}

async function activatePlanChange(
  tx: PlatformTx,
  invoice: PlatformInvoice,
  versionId: string,
) {
  const start = billingToday();
  const period = billingPeriod(start, invoice.interval, 0);
  await tx.platformSubscription.update({
    where: { id: invoice.subscriptionId },
    data: {
      status: 'cancelled',
      cancelledAt: new Date(),
      cancelReason: 'Replaced by a plan change',
      creditBalance: 0,
    },
  });
  const subscription = await tx.platformSubscription.create({
    data: {
      tenantId: invoice.tenantId,
      planVersionId: versionId,
      planName: invoice.planName,
      interval: invoice.interval,
      currency: invoice.currency,
      amount: invoice.amount + invoice.creditApplied,
      creditBalance: invoice.changeCredit - invoice.creditApplied,
      anchorDate: period.start,
      paidThrough: period.end,
      status: 'active',
    },
  });
  return tx.platformInvoice.update({
    where: { id: invoice.id },
    data: {
      subscriptionId: subscription.id,
      periodIndex: 0,
      periodStart: period.start,
      periodEnd: period.end,
    },
  });
}
