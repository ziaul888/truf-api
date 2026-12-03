import { filterValues, filterWhere } from '../common/filter-values.js';
import { assertBalanceSubmission, publicBalanceOf } from './booking-balance.js';
import type { WalletBalanceInput } from './bookings.schemas.js';
import { env } from '../config/env.js';
import { dashboardData } from '../prisma/dashboard-data-context.js';
import { Injectable } from '@nestjs/common';
import type { Paginated } from '../common/schemas.js';
import type { BookingStatus, Prisma } from '../generated/prisma/client.js';
import { StripeService } from '../payments/stripe.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SlotSettingsService } from '../slots/slot-settings.service.js';
import { toDbDate, venueNow } from '../slots/venue-time.js';
import { BookingCancellationService } from './booking-cancellation.service.js';
import { BookingNotifier } from './booking-notifier.service.js';
import { loadOwing, matchesDue, type DueFilter } from './booking-due.js';
import { hasUpcomingSlot } from './booking-slots.js';
import { REFUND_DUE, REFUND_DUE_BOOKING } from './refund-tracking.js';
import {
  toRefundBookingDto,
  type RefundBookingDto,
} from './refund-bookings.dto.js';
import type { ListRefundBookingsQuery } from './refund-bookings.schemas.js';
import {
  ABANDONED_CHECKOUT,
  bookingChanged,
  bookingNotFound,
  confirmationUrl,
  isValidBookingToken,
  dueOf,
  withUniqueReference,
} from './booking-rules.js';
import {
  BOOKING_DETAIL_INCLUDE,
  BOOKING_INCLUDE,
  customerCanCancel,
  customerCanPay,
  customerCanRequestCancel,
  toBookingDetailDto,
  toBookingDto,
  toPublicBookingDto,
  type BookingDetailDto,
  type BookingDto,
  type PublicBookingDto,
} from './booking.dto.js';
import type { ListBookingsQuery, MyBookingsQuery } from './bookings.schemas.js';
import { portalCardOn } from './portal-methods.js';

/** A signed-in customer's booking, with its signed link for view / cancel / pay. */
export type MyBookingDto = PublicBookingDto & { confirmationUrl: string };

export type BookingCounts = Record<Exclude<BookingStatus, never>, number>;

/** Read side of bookings, for the dashboard and the customer's signed link. */
@Injectable()
export class BookingQueriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SlotSettingsService,
    private readonly cancellation: BookingCancellationService,
    private readonly stripe: StripeService,
    private readonly notifier: BookingNotifier,
  ) {}

  /** `counts` ignore the status filter, for the stat cards. */
  async list(
    q: ListBookingsQuery,
  ): Promise<Paginated<BookingDto> & { counts: BookingCounts }> {
    const base: Prisma.BookingWhereInput = {
      ...listWhere(q),
      ...(q.due && { id: { in: await this.owingIds(q.due) } }),
      ...(q.refundDue && REFUND_DUE_BOOKING),
    };
    const where: Prisma.BookingWhereInput = {
      ...base,
      ...(q.status && { status: filterWhere(q.status) }),
    };
    const orderBy: Prisma.BookingOrderByWithRelationInput[] =
      q.sort === 'slot'
        ? [
            { slot: { date: 'asc' } },
            { slot: { startHour: 'asc' } },
            { slot: { startMinute: 'asc' } },
          ]
        : [{ createdAt: 'desc' }];
    const [rows, total, groups] = await this.prisma.$transaction([
      this.prisma.booking.findMany({
        where,
        include: BOOKING_INCLUDE,
        orderBy,
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      this.prisma.booking.count({ where }),
      this.prisma.booking.groupBy({
        by: ['status'],
        where: base,
        orderBy: { status: 'asc' },
        _count: { _all: true },
      }),
    ]);
    const counts: BookingCounts = {
      pending: 0,
      confirmed: 0,
      cancelled: 0,
      completed: 0,
      no_show: 0,
    };
    for (const g of groups)
      counts[g.status] = (g._count as { _all: number })._all;
    return {
      data: rows.map(toBookingDto),
      total,
      page: q.page,
      limit: q.limit,
      counts,
    };
  }

  /** Refund history across every method; due/recorded is tracked separately from booking status. */
  async refunds(
    q: ListRefundBookingsQuery,
  ): Promise<Paginated<RefundBookingDto>> {
    const { status, method: methods, ...filters } = q;
    const method = filterWhere(methods);
    const refunded: Prisma.PaymentWhereInput = {
      deletedAt: null,
      status: 'refunded',
      ...(method && { method }),
    };
    const where: Prisma.BookingWhereInput = {
      ...listWhere({ ...filters, sort: 'created' }),
      AND: [
        { payments: { some: refunded } },
        ...(status === 'due'
          ? [
              {
                ...REFUND_DUE_BOOKING,
                payments: {
                  some: {
                    ...REFUND_DUE,
                    ...(method && { AND: { method } }),
                  },
                },
              },
            ]
          : status === 'recorded'
            ? [{ NOT: REFUND_DUE_BOOKING }]
            : []),
      ],
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.booking.findMany({
        where,
        include: BOOKING_INCLUDE,
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      this.prisma.booking.count({ where }),
    ]);
    return {
      data: rows.map(toRefundBookingDto),
      total,
      page: q.page,
      limit: q.limit,
    };
  }

  private async owingIds(filter: DueFilter | DueFilter[]): Promise<string[]> {
    const now = venueNow();
    const due = filterValues(filter);
    return (await loadOwing(this.prisma))
      .filter((b) => due.some((value) => matchesDue(b, value, now)))
      .map((b) => b.id);
  }

  async get(id: string): Promise<BookingDetailDto> {
    const booking = await this.prisma.booking.findFirst({
      where: { id, deletedAt: null },
      include: BOOKING_DETAIL_INCLUDE,
    });
    if (!booking) throw bookingNotFound();
    const totalBookings = await this.prisma.booking.count({
      where: {
        customerId: booking.customerId,
        deletedAt: null,
        status: { not: 'cancelled' },
      },
    });
    return toBookingDetailDto(booking, totalBookings);
  }

  /** The next pending or confirmed bookings from now (dashboard home). */
  async upcoming(limit: number): Promise<BookingDto[]> {
    const rows = await this.prisma.booking.findMany({
      where: {
        deletedAt: null,
        status: { in: ['pending', 'confirmed'] },
        ...hasUpcomingSlot(venueNow()),
      },
      include: BOOKING_INCLUDE,
      orderBy: [
        { slot: { date: 'asc' } },
        { slot: { startHour: 'asc' } },
        { slot: { startMinute: 'asc' } },
      ],
      take: limit,
    });
    return rows.map(toBookingDto);
  }

  /** Every booking made with the signed-in customer's phone, guest and staff bookings included. */
  async listMine(
    phone: string | null,
    q: MyBookingsQuery,
  ): Promise<Paginated<MyBookingDto>> {
    if (!phone) return { data: [], total: 0, page: q.page, limit: q.limit };
    const now = venueNow();
    const upcoming: Prisma.BookingWhereInput = {
      status: { in: ['pending', 'confirmed'] },
      ...hasUpcomingSlot(now),
    };
    const where: Prisma.BookingWhereInput = {
      deletedAt: null,
      customer: { phone },
      ...(q.scope === 'upcoming'
        ? { ...upcoming, NOT: ABANDONED_CHECKOUT }
        : { NOT: [ABANDONED_CHECKOUT, upcoming] }),
    };
    const dir = q.scope === 'upcoming' ? 'asc' : 'desc';
    const [rows, total, settings] = await Promise.all([
      this.prisma.booking.findMany({
        where,
        include: BOOKING_INCLUDE,
        orderBy: [
          { slot: { date: dir } },
          { slot: { startHour: dir } },
          { slot: { startMinute: dir } },
        ],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      this.prisma.booking.count({ where }),
      this.settings.get(),
    ]);
    const { cancellationCutoffHours } = settings;
    const data = rows.map((b) => ({
      ...toPublicBookingDto(
        b,
        customerCanCancel(b, now, cancellationCutoffHours),
        portalCardOn(settings) && customerCanPay(b),
        customerCanRequestCancel(b, now, cancellationCutoffHours),
        cancellationCutoffHours,
      ),
      balance: publicBalanceOf(b, settings),
      confirmationUrl: confirmationUrl(b.id),
    }));
    return { data, total, page: q.page, limit: q.limit };
  }

  /** 404 without a valid token, so booking ids can't be guessed. */
  async getPublic(
    id: string,
    token: string | undefined,
  ): Promise<PublicBookingDto> {
    if (!isValidBookingToken(id, token)) throw bookingNotFound();
    const booking = await this.prisma.booking.findFirst({
      where: { id, deletedAt: null },
      include: BOOKING_INCLUDE,
    });
    if (!booking) throw bookingNotFound();
    const settings = await this.settings.get();
    const { cancellationCutoffHours } = settings;
    const now = venueNow();
    return {
      ...toPublicBookingDto(
        booking,
        customerCanCancel(booking, now, cancellationCutoffHours),
        portalCardOn(settings) && customerCanPay(booking),
        customerCanRequestCancel(booking, now, cancellationCutoffHours),
        cancellationCutoffHours,
      ),
      balance: publicBalanceOf(booking, settings),
    };
  }

  async submitBalance(
    id: string,
    token: string | undefined,
    input: WalletBalanceInput,
  ) {
    if (!isValidBookingToken(id, token)) throw bookingNotFound();
    const settings = await this.settings.get();
    await withUniqueReference(() =>
      this.prisma.$transaction(async (tx) => {
        const booking = await tx.booking.findFirst({
          where: { id, deletedAt: null },
          include: BOOKING_INCLUDE,
        });
        if (!booking) throw bookingNotFound();
        assertBalanceSubmission(booking, input.method, settings);
        const { count } = await tx.booking.updateMany({
          where: {
            id,
            status: 'confirmed',
            updatedAt: booking.updatedAt,
            balanceDueAt: { gt: new Date() },
            cancelRequestedAt: null,
          },
          data: { status: 'pending' },
        });
        if (!count) throw bookingChanged();
        await tx.payment.create({
          data: {
            ...input,
            bookingId: id,
            amount: dueOf(booking, booking.payments),
            currency: dashboardData.getStore()?.currency ?? env.CURRENCY,
            status: 'pending',
          },
        });
      }),
    );
    return this.getPublic(id, token);
  }

  /** Customer cancel through the signed link: full refund, slot freed, email sent. */
  async cancelPublic(
    id: string,
    token: string | undefined,
  ): Promise<PublicBookingDto> {
    if (!isValidBookingToken(id, token)) throw bookingNotFound();
    const booking = await this.prisma.booking.findUnique({ where: { id } });
    await this.cancellation.cancel(id, {
      actorId: null,
      refund: true,
      notify: true,
      byCustomer: true,
    });
    await this.notifier.customerCancelledToStaff(id);
    if (booking?.status === 'pending' && booking.stripeCheckoutSessionId) {
      await this.stripe.expireSession(booking.stripeCheckoutSessionId);
    }
    return this.getPublic(id, token);
  }
}

function listWhere(q: ListBookingsQuery): Prisma.BookingWhereInput {
  const search = q.search;
  return {
    deletedAt: null,
    ...(q.paymentStatus && { paymentStatus: filterWhere(q.paymentStatus) }),
    ...(q.groundId && { groundId: filterWhere(q.groundId) }),
    ...(q.customerId && { customerId: q.customerId }),
    ...(q.from &&
      q.to && {
        slot: { date: { gte: toDbDate(q.from), lte: toDbDate(q.to) } },
      }),
    ...(search && {
      OR: [
        { bookingNumber: { contains: search, mode: 'insensitive' } },
        { contactName: { contains: search, mode: 'insensitive' } },
        // A booking number or name containing digits is not a phone-number search.
        ...(/^[\d\s()+.-]+$/.test(search) && /\d/.test(search)
          ? [{ contactPhone: { contains: search.replace(/[^\d+]/g, '') } }]
          : []),
        { customer: { name: { contains: search, mode: 'insensitive' } } },
      ],
    }),
  };
}
