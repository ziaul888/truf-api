import { env } from '../config/env.js';
import { dashboardData } from '../prisma/dashboard-data-context.js';
import { slotHour } from '../slots/slot-time.js';
import { fromDbDate, venueSlotDeadline } from '../slots/venue-time.js';
import { primaryOf } from './booking-slots.js';
import type { BookingRow } from './booking.dto.js';
import type { PaymentMethod } from '../generated/prisma/client.js';
import { isWalletMethod } from './booking-rules.js';

export function cancellationDeadlineOf(booking: BookingRow, hours: number) {
  if (
    booking.source !== 'portal' ||
    !['pending', 'confirmed'].includes(booking.status)
  )
    return null;
  const { slot } = primaryOf(booking);
  const timeZone = dashboardData.getStore()?.timezone ?? env.VENUE_TIMEZONE;
  return {
    ...venueSlotDeadline(
      fromDbDate(slot.date),
      slotHour(slot),
      hours,
      timeZone,
    ),
    timeZone,
  };
}

export type CustomerPaymentLine = { method: PaymentMethod; amount: number };
export type CustomerRefundLine = CustomerPaymentLine & {
  status: 'pending' | 'sent' | 'issued' | 'recorded';
};

export function cancellationPaymentsOf(booking: BookingRow) {
  const collected = new Map<PaymentMethod, number>();
  const refunds = new Map<string, CustomerRefundLine>();
  for (const payment of booking.payments) {
    const { method, amount } = payment;
    if (payment.status === 'succeeded') {
      collected.set(method, (collected.get(method) ?? 0) + amount);
    } else if (payment.status === 'refunded') {
      const status = isWalletMethod(method)
        ? payment.refundNote === 'Before refund tracking'
          ? 'recorded'
          : payment.refundSentAt
            ? 'sent'
            : 'pending'
        : payment.stripeRefundId
          ? 'issued'
          : 'recorded';
      const key = `${method}:${status}`;
      refunds.set(key, {
        method,
        status,
        amount: (refunds.get(key)?.amount ?? 0) + amount,
      });
    }
  }
  return {
    collected: [...collected].map(([method, amount]) => ({ method, amount })),
    refunds: [...refunds.values()],
  };
}
