import { randomUUID } from 'node:crypto';
import type { PlatformSubscription } from '../generated/prisma/client.js';
import type { PlatformTx } from './platform-command.js';
import { billingPeriod } from './platform-billing-dates.js';
import { toDbDate } from '../slots/venue-time.js';
export function createPlatformInvoice(
  tx: PlatformTx,
  sub: PlatformSubscription,
  index: number,
  dueOn: string,
) {
  const period = billingPeriod(sub.anchorDate, sub.interval, index);
  const creditApplied = Math.min(sub.amount, sub.creditBalance);
  const amount = sub.amount - creditApplied;
  return tx.platformInvoice.create({
    data: {
      number: newInvoiceNumber(),
      tenantId: sub.tenantId,
      subscriptionId: sub.id,
      periodIndex: index,
      periodStart: period.start,
      periodEnd: period.end,
      dueOn: toDbDate(dueOn),
      planName: sub.planName,
      interval: sub.interval,
      currency: sub.currency,
      amount,
      creditApplied,
      status: amount === 0 ? 'paid' : 'issued',
    },
  });
}

export function newInvoiceNumber() {
  return 'INV-' + randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase();
}
