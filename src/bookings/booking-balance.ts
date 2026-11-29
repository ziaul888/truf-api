import { AppError } from '../common/app-error.js';
import { env } from '../config/env.js';
import { dashboardData } from '../prisma/dashboard-data-context.js';
import { slotHour } from '../slots/slot-time.js';
import type { SlotSettings } from '../slots/slots.schemas.js';
import { fromDbDate, venueSlotDeadline } from '../slots/venue-time.js';
import type { BookingRow } from './booking.dto.js';
import { cashDepositPercentOf, portalWallets } from './portal-methods.js';
import { dueOf, isUnderReview, pendingWalletPayment } from './booking-rules.js';

export const BALANCE_EXPIRED_REASON = 'Balance payment deadline passed';
export const BALANCE_MINIMUM_LEAD_MS = 30 * 60_000;

export function balanceHoursOf(settings: SlotSettings): number {
  const deposit = cashDepositPercentOf(settings);
  if (
    !settings.balanceDueHours ||
    deposit === null ||
    deposit >= 100 ||
    !settings.portalCashEnabled
  )
    return 0;
  return Math.max(
    settings.balanceDueHours,
    settings.cancellationCutoffHours + 1,
  );
}

export function balanceDeadlineFor(
  date: string,
  startHour: number,
  hours: number,
) {
  const timeZone = dashboardData.getStore()?.timezone ?? env.VENUE_TIMEZONE;
  return venueSlotDeadline(date, startHour, hours, timeZone).at;
}

export const balanceDeadlineOf = (slot: BookingRow['slot'], hours: number) =>
  balanceDeadlineFor(fromDbDate(slot.date), slotHour(slot), hours);

export function canKeepWithBalance(b: BookingRow, now = new Date()) {
  return (
    b.source === 'portal' &&
    b.payAtVenue &&
    b.status === 'confirmed' &&
    b.paymentStatus === 'partial' &&
    b.balanceDueAt != null &&
    b.balanceDueAt > now
  );
}

export function expiredBalance(b: BookingRow, now = new Date()) {
  return (
    b.balanceDueAt != null &&
    b.balanceDueAt <= now &&
    b.status === 'confirmed' &&
    dueOf(b, b.payments) > 0
  );
}

export function requiresAdvanceRefundOnExpiry(b: BookingRow) {
  return (
    b.balanceDueAt != null &&
    b.confirmedAt != null &&
    b.confirmedAt >= b.balanceDueAt
  );
}

export function balanceUnderReview(b: BookingRow) {
  return (
    b.balanceDueAt != null &&
    b.confirmedAt != null &&
    isUnderReview(b, b.payments)
  );
}

export function publicBalanceOf(b: BookingRow, settings: SlotSettings) {
  if (b.balanceDueAt == null) return null;
  const initialDeposit =
    b.status === 'pending' && b.confirmedAt == null
      ? (pendingWalletPayment(b.payments)?.amount ?? 0)
      : 0;
  const amount = Math.max(0, dueOf(b, b.payments) - initialDeposit);
  const expired =
    b.status === 'cancelled' && b.cancelReason === BALANCE_EXPIRED_REASON;
  const underReview = balanceUnderReview(b);
  const wallets =
    b.status === 'confirmed' &&
    !b.cancelRequestedAt &&
    amount > 0 &&
    b.balanceDueAt.getTime() > Date.now()
      ? portalWallets(settings)
      : [];
  return {
    deadline: b.balanceDueAt,
    timeZone: dashboardData.getStore()?.timezone ?? env.VENUE_TIMEZONE,
    amount,
    expired,
    underReview,
    wallets,
  };
}

export function assertBalanceSubmission(
  b: BookingRow,
  method: string,
  settings: SlotSettings,
) {
  if (
    b.balanceDueAt == null ||
    b.status !== 'confirmed' ||
    b.cancelRequestedAt ||
    pendingWalletPayment(b.payments) ||
    dueOf(b, b.payments) <= 0
  ) {
    throw new AppError(
      'This booking is not ready for a balance payment. Check its current status.',
      409,
      'BALANCE_NOT_AVAILABLE',
    );
  }
  if (Date.now() >= b.balanceDueAt.getTime()) {
    throw new AppError(
      'The balance payment deadline has passed. Contact the venue if you already sent money.',
      409,
      'BALANCE_DEADLINE_PASSED',
    );
  }
  if (!portalWallets(settings).some((wallet) => wallet.method === method)) {
    throw new AppError(
      'That wallet is no longer available. Contact the venue if you already sent money.',
      409,
      'WALLET_NOT_AVAILABLE',
    );
  }
}
