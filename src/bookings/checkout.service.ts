import {
  assertAcceptedPrice,
  lockAvailableSlots,
  priceSlots,
} from '../slots/slot-discounts.js';
import {
  BALANCE_MINIMUM_LEAD_MS,
  balanceDeadlineFor,
  balanceDeadlineOf,
  balanceHoursOf,
} from './booking-balance.js';
import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { AppError } from '../common/app-error.js';
import { env } from '../config/env.js';
import {
  contactEmailOf,
  upsertCustomerByPhone,
} from '../customers/customer-upsert.js';
import type { Ground, Slot } from '../generated/prisma/client.js';
import { VISIBLE_GROUND } from '../grounds/ground-rules.js';
import {
  cardPaymentsEnabled,
  StripeService,
} from '../payments/stripe.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { dashboardData } from '../prisma/dashboard-data-context.js';
import { SlotSettingsService } from '../slots/slot-settings.service.js';
import {
  assertDayOpen,
  groundNotFound,
  slotInPast,
} from '../slots/slot-rules.js';
import type { SlotSettings } from '../slots/slots.schemas.js';
import { slotHour } from '../slots/slot-time.js';
import {
  addDays,
  hasStarted,
  minutesUntil,
  venueNow,
} from '../slots/venue-time.js';
import { BookingCancellationService } from './booking-cancellation.service.js';
import { slotLimitOf } from './booking-limits.js';
import { BookingNotifier } from './booking-notifier.service.js';
import { BOOKING_INCLUDE, customerCanPay } from './booking.dto.js';
import {
  bookingNotFound,
  bookingNotPending,
  dueOf,
  bookingToken,
  confirmationUrl,
  isUnderReview,
  isValidBookingToken,
  isWalletMethod,
  methodName,
  paymentUnderReview,
  slotNotAvailable,
  withBookingNumber,
  type WalletMethod,
} from './booking-rules.js';
import { spanOf, sumPrice, windowTimes } from './booking-slots.js';
import type {
  CheckoutInput,
  CheckoutOptionsQuery,
} from './bookings.schemas.js';
import { assertCanBookUnpaid } from './checkout-limits.js';
import { claimSlots, requestedStarts, resolveSlots } from './checkout-slots.js';
import { assertCashDepositInput } from './cash-deposit.js';
import {
  cashDepositPercentOf,
  depositOf,
  portalCardOn,
  portalCashOn,
  portalWalletNumber,
  portalWallets,
} from './portal-methods.js';

export interface CheckoutResult {
  bookingId: string;
  paymentMethod: CheckoutInput['paymentMethod'];
  /** Card: send the customer here (Stripe). Null for cash, bKash and Nagad. */
  checkoutUrl: string | null;
  /** The booking's signed link (the confirmation page). */
  confirmationUrl: string;
}

export interface DuePaymentResult extends CheckoutResult {
  /** What the customer is paying now (absent when resuming a card checkout). */
  amount?: number;
}

/** What the portal's checkout form needs to know. */
export interface CheckoutOptions {
  cardEnabled: boolean;
  cashEnabled: boolean;
  /** bKash / Nagad numbers the customer can send money to; only those the admin has set. */
  wallets: { method: WalletMethod; number: string }[];
  serviceFee: number;
  currency: string;
  holdMinutes: number;
  /** Most slots one booking can hold. */
  maxSlotsPerBooking: number;
  /** A cash checkout also pays this percent of the total by bKash / Nagad (a deposit); null when there is no deposit. */
  cashDepositPercent: number | null;
  balanceDueHours?: number;
  balanceCheckoutMinimum?: { date: string; time: string };
  /** Last instant before which this selection can be booked using a deposit. */
  bookingMoneyClosesAt?: string;
}

const outsideWindow = (message: string) =>
  new AppError(message, 400, 'OUTSIDE_BOOKING_WINDOW');
const emailRequired = () =>
  new AppError(
    'Enter your email: your booking link is sent there. Or sign in with your phone',
    400,
    'EMAIL_REQUIRED',
  );

/**
 * Portal checkout.
 * - Card: holds the slot (status `held`) for `holdMinutes` and creates a pending booking in one
 *   transaction, then opens a Stripe Checkout Session. The webhook confirms it; the hold sweep
 *   releases it if the customer doesn't pay.
 * - Cash ("pay at the venue"): books the slot and creates a pending, unpaid booking that waits
 *   in the staff review queue. Off when the `portalCashEnabled` setting is. With `cashDepositEnabled` it
 *   also carries a pending bKash / Nagad payment for the deposit, like the next case (`cash-deposit.ts`).
 * - bKash / Nagad: the customer has sent the total to the venue's number and gives the TrxID.
 *   Books the slot like cash, with a pending payment that staff verify in their own app. Off
 *   while the admin hasn't set that number or has switched it off (`portal-methods.ts`, as card).
 * - Cash, bKash and Nagad need a signed-in customer and are capped per phone (`checkout-limits.ts`).
 * - One booking can hold up to MAX_SLOTS_PER_BOOKING slots of one ground and date: one booking number,
 *   one payment, the service fee once. All slots are taken together or none (`checkout-slots.ts`).
 */
@Injectable()
export class CheckoutService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeService,
    private readonly settings: SlotSettingsService,
    private readonly cancellation: BookingCancellationService,
    private readonly notifier: BookingNotifier,
  ) {}

  async options({
    date,
    startTime,
  }: CheckoutOptionsQuery = {}): Promise<CheckoutOptions> {
    const settings = await this.settings.get();
    const { serviceFee, holdMinutes } = settings;
    const balanceDueHours = balanceHoursOf(settings);
    const minimum = venueNow(
      new Date(
        Date.now() + balanceDueHours * 3_600_000 + BALANCE_MINIMUM_LEAD_MS,
      ),
    );
    const cutoff =
      date && startTime && balanceDueHours > 0
        ? balanceDeadlineFor(
            date,
            Number(startTime.slice(0, 2)) + Number(startTime.slice(3)) / 60,
            balanceDueHours,
          ).getTime() - BALANCE_MINIMUM_LEAD_MS
        : undefined;
    return {
      cardEnabled: portalCardOn(settings),
      cashEnabled: portalCashOn(settings),
      wallets: portalWallets(settings),
      serviceFee,
      currency: dashboardData.getStore()?.currency ?? env.CURRENCY,
      holdMinutes,
      maxSlotsPerBooking: slotLimitOf(settings),
      cashDepositPercent: cashDepositPercentOf(settings),
      ...(cutoff !== undefined && {
        bookingMoneyClosesAt: new Date(cutoff).toISOString(),
      }),
      ...(balanceDueHours > 0 && {
        balanceDueHours,
        balanceCheckoutMinimum: {
          date: minimum.date,
          time: `${String(Math.floor(minimum.minutes / 60)).padStart(2, '0')}:${String(minimum.minutes % 60).padStart(2, '0')}`,
        },
      }),
    };
  }

  /**
   * `verifiedPhone`: the signed-in customer's number. The booking goes on it, and the name and
   * email given update their record (a guest checkout never changes a customer record). The email
   * is optional only when signed in (blank: their stored one, else none); a guest card checkout
   * needs one, as the booking link only reaches them by email (`400 EMAIL_REQUIRED`).
   */
  async start(
    body: CheckoutInput,
    verifiedPhone?: string,
  ): Promise<CheckoutResult> {
    const input = verifiedPhone
      ? { ...body, customerPhone: verifiedPhone }
      : body;
    const settings = await this.settings.get();
    assertMethodAvailable(input.paymentMethod, settings);
    assertCashDepositInput(input, settings);
    await assertCanBookUnpaid(this.prisma, input.paymentMethod, verifiedPhone);
    if (!verifiedPhone && !input.customerEmail) throw emailRequired();
    const ground = await this.prisma.ground.findFirst({
      where: { id: input.groundId, ...VISIBLE_GROUND },
    });
    if (!ground) throw groundNotFound();
    const slots = await resolveSlots(
      this.prisma,
      ground.id,
      input.date,
      requestedStarts(input, slotLimitOf(settings)),
    );
    for (const slot of slots) assertBookable(slot, input.date, settings);
    assertDayOpen(ground, input.date);

    const { bookingId, total } = await this.reserve(
      input,
      ground,
      slots,
      settings,
      Boolean(verifiedPhone),
    );
    if (input.paymentMethod !== 'card') {
      await this.notifier.received(bookingId);
      await this.notifier.newBookingToAdmins(bookingId);
      return {
        bookingId,
        paymentMethod: input.paymentMethod,
        checkoutUrl: null,
        confirmationUrl: confirmationUrl(bookingId),
      };
    }
    return this.startCard(bookingId, input, ground, slots, total);
  }

  /** Opens the Stripe session for a held booking; if that fails the slots go back straight away. */
  private async startCard(
    bookingId: string,
    input: CheckoutInput,
    ground: Ground,
    slots: Slot[],
    total: number,
  ): Promise<CheckoutResult> {
    const { startTime, endTime } = windowTimes(spanOf(slots));
    try {
      const session = await this.stripe.createCheckoutSession({
        bookingId,
        total,
        customerEmail: input.customerEmail,
        description: `${ground.name}, ${input.date} ${startTime}–${endTime}`,
        successUrl: `${env.PUBLIC_APP_URL}/confirmation/${bookingId}?token=${bookingToken(bookingId)}`,
        cancelUrl: `${env.PUBLIC_APP_URL}/grounds/${ground.id}`,
      });
      await this.prisma.booking.update({
        where: { id: bookingId },
        data: { stripeCheckoutSessionId: session.id },
      });
      return {
        bookingId,
        paymentMethod: 'card',
        checkoutUrl: session.url,
        confirmationUrl: confirmationUrl(bookingId),
      };
    } catch (err) {
      // No way to pay: give every slot back straight away.
      await this.cancellation.cancel(bookingId, {
        actorId: null,
        reason: 'Payment could not be started',
        refund: false,
        notify: false,
      });
      throw err;
    }
  }

  /**
   * "Complete payment" on a pending booking: the open Stripe link while the hold lasts. Needs only the
   * Stripe keys: a checkout already under way can finish after the admin switches card off.
   */
  async resume(
    bookingId: string,
    token: string | undefined,
  ): Promise<CheckoutResult> {
    if (!cardPaymentsEnabled()) throw cardNotAvailable();
    if (!isValidBookingToken(bookingId, token)) throw bookingNotFound();
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
    });
    if (!booking) throw bookingNotFound();
    const url =
      booking.status === 'pending' && booking.stripeCheckoutSessionId
        ? await this.stripe.openSessionUrl(booking.stripeCheckoutSessionId)
        : null;
    if (!url)
      throw bookingNotPending('This booking is no longer waiting for payment');
    return {
      bookingId,
      paymentMethod: 'card',
      checkoutUrl: url,
      confirmationUrl: confirmationUrl(bookingId),
    };
  }

  /**
   * "Pay now" on the customer's booking page: a Stripe Checkout Session for what's still due
   * (pay-at-venue, unpaid staff bookings, or the rest after an advance). The webhook records it.
   */
  async payDue(
    bookingId: string,
    token: string | undefined,
  ): Promise<DuePaymentResult> {
    if (!portalCardOn(await this.settings.get())) throw cardNotAvailable();
    if (!isValidBookingToken(bookingId, token)) throw bookingNotFound();
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, deletedAt: null },
      include: BOOKING_INCLUDE,
    });
    if (!booking) throw bookingNotFound();
    if (isUnderReview(booking, booking.payments))
      throw paymentUnderReview('The venue is still verifying your payment');
    // A card checkout still in progress: hand back its open Stripe page.
    if (
      booking.source === 'portal' &&
      !booking.payAtVenue &&
      booking.status === 'pending'
    )
      return this.resume(bookingId, token);
    if (!customerCanPay(booking))
      throw new AppError('Nothing is due on this booking', 409, 'NOTHING_DUE');

    const due = dueOf(booking, booking.payments);
    const link = confirmationUrl(bookingId);
    const session = await this.stripe.createCheckoutSession({
      bookingId,
      purpose: 'due',
      total: due,
      customerEmail: booking.contactEmail,
      description: `Booking ${booking.bookingNumber}: ${booking.ground.name}`,
      successUrl: link,
      cancelUrl: link,
    });
    return {
      bookingId,
      paymentMethod: 'card',
      checkoutUrl: session.url,
      confirmationUrl: link,
      amount: due,
    };
  }

  /**
   * The race-safe part: only one request can take the slots from available — to `held` while a
   * card payment is under way, or straight to `booked` for pay-at-venue, bKash and Nagad. One
   * conditional update takes all of them, so a slot taken meanwhile rolls the whole booking back
   * (409 SLOT_NOT_AVAILABLE), as does a TrxID already used (409 REFERENCE_ALREADY_USED).
   */
  private reserve(
    input: CheckoutInput,
    ground: Ground,
    selected: Slot[],
    settings: SlotSettings,
    verified: boolean,
  ): Promise<{ bookingId: string; total: number }> {
    const bookingId = randomUUID();
    return withBookingNumber((bookingNumber) =>
      this.prisma.$transaction(async (tx) => {
        const locked = await lockAvailableSlots(
          tx,
          selected.map((slot) => slot.id),
        );
        const byId = new Map(locked.map((slot) => [slot.id, slot]));
        const slots = await priceSlots(
          tx,
          selected.map((slot) => byId.get(slot.id)!),
        );
        for (const slot of slots) assertBookable(slot, input.date, settings);
        const amount = sumPrice(slots);
        const total = amount + settings.serviceFee;
        assertAcceptedPrice(slots, total, input.acceptedPrice);
        const primary = slots[0]!;
        const deposit = cashDepositPercentOf(settings);
        const balanceHours = balanceHoursOf(settings);
        const balanceDueAt =
          input.paymentMethod === 'cash' &&
          deposit !== null &&
          depositOf(total, deposit) < total &&
          balanceHours > 0
            ? balanceDeadlineOf(primary, balanceHours)
            : null;
        if (balanceDueAt && input.balanceDueHours !== balanceHours) {
          throw new AppError(
            'The balance rule changed. Reload checkout before sending a payment. If you already sent money, contact the venue.',
            409,
            'BALANCE_TERMS_CHANGED',
          );
        }
        if (
          balanceDueAt &&
          balanceDueAt.getTime() <= Date.now() + BALANCE_MINIMUM_LEAD_MS
        ) {
          throw new AppError(
            'This slot requires full payment. If you already sent a deposit, contact the venue.',
            400,
            'BOOKING_MONEY_WINDOW_CLOSED',
          );
        }
        const slotData =
          input.paymentMethod !== 'card'
            ? { status: 'booked' as const }
            : {
                status: 'held' as const,
                heldUntil: new Date(Date.now() + settings.holdMinutes * 60_000),
                heldByBookingId: bookingId,
              };
        await claimSlots(tx, slots, slotData);
        const contact = {
          name: input.customerName,
          email: input.customerEmail,
          phone: input.customerPhone,
        };
        const customerId = await upsertCustomerByPhone(tx, contact, verified);
        const contactEmail = await contactEmailOf(
          tx,
          customerId,
          contact.email,
        );
        await tx.booking.create({
          data: {
            id: bookingId,
            bookingNumber,
            source: 'portal',
            groundId: ground.id,
            slotId: primary.id,
            liveSlotId: primary.id,
            customerId,
            contactName: contact.name,
            contactEmail,
            contactPhone: contact.phone,
            amount,
            serviceFee: settings.serviceFee,
            total,
            payAtVenue: input.paymentMethod === 'cash',
            ...(balanceDueAt && { balanceDueAt }),
            bookingSlots: {
              create: slots.map((s) => ({
                slotId: s.id,
                liveSlotId: s.id,
                price: s.price,
              })),
            },
            payments: walletPaymentOf(
              input,
              total,
              cashDepositPercentOf(settings),
            ),
            events: {
              create: { type: 'created', detail: createdDetail(input) },
            },
          },
        });
        return { bookingId, total };
      }),
    );
  }
}

const cardNotAvailable = () =>
  new AppError(
    'Card payment is not available right now',
    400,
    'CARD_NOT_AVAILABLE',
  );

/** Each payment method only while the portal offers it (`portal-methods.ts`). */
function assertMethodAvailable(
  method: CheckoutInput['paymentMethod'],
  settings: SlotSettings,
) {
  if (method === 'card' && !portalCardOn(settings)) throw cardNotAvailable();
  if (method === 'cash' && !portalCashOn(settings)) {
    throw new AppError(
      'Paying at the venue is not available right now. Please pay by card',
      400,
      'CASH_NOT_AVAILABLE',
    );
  }
  if (isWalletMethod(method) && !portalWalletNumber(settings, method)) {
    throw new AppError(
      `${methodName(method)} payment is not available right now`,
      400,
      'WALLET_NOT_AVAILABLE',
    );
  }
}

/**
 * bKash / Nagad: the money the customer says they sent, pending until staff verify it. For a bKash / Nagad
 * booking that is the whole total; for cash with a deposit (`depositPercent`, already validated) just the deposit.
 */
function walletPaymentOf(
  input: CheckoutInput,
  total: number,
  depositPercent: number | null,
) {
  const wallet = isWalletMethod(input.paymentMethod)
    ? { method: input.paymentMethod, amount: total }
    : input.paymentMethod === 'cash' &&
        input.depositMethod &&
        depositPercent !== null
      ? {
          method: input.depositMethod,
          amount: depositOf(total, depositPercent),
        }
      : null;
  if (!wallet) return undefined;
  return {
    create: {
      ...wallet,
      currency: dashboardData.getStore()?.currency ?? env.CURRENCY,
      status: 'pending' as const,
      reference: input.reference!,
      payerNumber: input.payerNumber!,
    },
  };
}

function createdDetail(input: CheckoutInput) {
  if (input.paymentMethod === 'cash') {
    return input.depositMethod
      ? `Booked on the portal, paying cash at the venue after a ${methodName(input.depositMethod)} deposit (TrxID ${input.reference}), waiting for staff to verify`
      : 'Booked on the portal, paying cash at the venue';
  }
  if (input.paymentMethod === 'card') return 'Checkout started on the portal';
  return `Booked on the portal, paid by ${methodName(input.paymentMethod)} (TrxID ${input.reference}), waiting for staff to verify`;
}

/** Customers can book only free slots, inside the booking window and outside the cutoff. */
function assertBookable(slot: Slot, date: string, settings: SlotSettings) {
  const now = venueNow();
  if (hasStarted(now, date, slotHour(slot))) throw slotInPast();
  if (slot.status !== 'available') throw slotNotAvailable();
  if (date > addDays(now.date, settings.advanceBookingDays)) {
    throw outsideWindow(
      `Bookings open ${settings.advanceBookingDays} days ahead`,
    );
  }
  if (
    minutesUntil(now, date, slotHour(slot)) <=
    settings.cancellationCutoffHours * 60
  ) {
    throw outsideWindow(
      `Online bookings close ${settings.cancellationCutoffHours} hours before the start`,
    );
  }
}
