import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import {
  ABANDONED_CHECKOUT,
  CARD_CHECKOUT_IN_PROGRESS,
  dueOf,
  isWalletMethod,
  pendingWalletPayment,
  WALLET_METHODS,
} from '../bookings/booking-rules.js';
import { BALANCE_EXPIRED_REASON } from '../bookings/booking-balance.js';
import { env } from '../config/env.js';
import type {
  Prisma,
  WebPushSubscription,
} from '../generated/prisma/client.js';
import { TenantDashboardDatabase } from '../owner/tenant-dashboard-database.service.js';
import { dashboardData } from '../prisma/dashboard-data-context.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { WebPushService } from './web-push.service.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const EVENT_TYPES = [
  'created',
  'confirmed',
  'cancelled',
  'cancel_requested',
] as const;
const PENDING_WALLET = {
  status: 'pending',
  method: { in: [...WALLET_METHODS] },
  deletedAt: null,
} as const satisfies Prisma.PaymentWhereInput;
const RECORDED_REFUND = { status: 'refunded', deletedAt: null } as const;

function reminderEligible(
  row: {
    status: string;
    balanceDueAt: Date | null;
    cancelRequestedAt: Date | null;
    total: number;
    payments: Parameters<typeof dueOf>[1] &
      Parameters<typeof pendingWalletPayment>[0];
  },
  now: Date,
) {
  return (
    row.status === 'confirmed' &&
    row.balanceDueAt !== null &&
    row.balanceDueAt > now &&
    row.balanceDueAt.getTime() <= now.getTime() + HOUR &&
    !row.cancelRequestedAt &&
    !pendingWalletPayment(row.payments) &&
    dueOf(row, row.payments) > 0
  );
}

@Injectable()
export class WebPushJobs implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(WebPushJobs.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly db: PrismaService,
    private readonly dashboard: TenantDashboardDatabase,
    private readonly push: WebPushService,
  ) {}

  onApplicationBootstrap() {
    if (env.NODE_ENV === 'test' || !this.push.config().publicKey) return;
    const run = () =>
      void this.run().catch(() =>
        this.logger.error('Booking notification scan failed'),
      );
    run();
    this.timer = setInterval(run, MINUTE);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  async run(now = new Date()) {
    if (this.running || !this.push.config().publicKey) return;
    this.running = true;
    try {
      await this.db.webPushDelivery.deleteMany({
        where: { expiresAt: { lte: now } },
      });
      const scopes = await this.db.webPushSubscription.findMany({
        distinct: ['tenantId'],
        select: { tenantId: true },
      });
      if (scopes.some(({ tenantId }) => !tenantId)) await this.scan('', now);
      const ids = scopes.map(({ tenantId }) => tenantId).filter(Boolean);
      if (ids.length) {
        await this.dashboard.forConfiguredTurfs(
          'booking push alerts',
          async () => {
            const scope = dashboardData.getStore();
            if (scope) await this.scan(scope.tenantId, now, scope.portalSlug);
          },
          ids,
        );
      }
    } finally {
      this.running = false;
    }
  }

  private async scan(tenantId: string, now: Date, slug?: string) {
    const subscriptions = await dashboardData.exit(() =>
      this.db.webPushSubscription.findMany({ where: { tenantId } }),
    );
    const staff = subscriptions.filter((item) => item.audience === 'staff');
    const customers = subscriptions.filter(
      (item) => item.audience === 'customer',
    );
    const staffVersions = staff.length
      ? await dashboardData.exit(() =>
          this.push.staffVersions(
            tenantId,
            staff.map((item) => item.userId),
          ),
        )
      : new Map<string, string>();
    const staffDevices = staff.filter(
      (item) => staffVersions.get(item.userId) === item.version,
    );
    if (!staffDevices.length && !customers.length) return;

    const recent = new Date(now.getTime() - HOUR);
    const inWindow = { gt: recent, lte: now };
    const where = {
      deletedAt: null,
      source: 'portal',
      NOT: [ABANDONED_CHECKOUT, CARD_CHECKOUT_IN_PROGRESS],
      OR: [
        {
          events: {
            some: { type: { in: [...EVENT_TYPES] }, createdAt: inWindow },
          },
        },
        {
          payments: {
            some: {
              OR: [
                { ...PENDING_WALLET, createdAt: inWindow },
                { ...RECORDED_REFUND, method: 'card', refundedAt: inWindow },
                {
                  ...RECORDED_REFUND,
                  method: { in: [...WALLET_METHODS] },
                  refundSentAt: inWindow,
                },
              ],
            },
          },
        },
        {
          status: 'confirmed',
          balanceDueAt: { gt: now, lte: new Date(now.getTime() + HOUR) },
        },
      ],
    } satisfies Prisma.BookingWhereInput;
    const portalBase = slug ? `/turf/${encodeURIComponent(slug)}` : '';
    let lastId: string | undefined;
    for (;;) {
      const bookings = await this.db.booking.findMany({
        where,
        orderBy: { id: 'asc' },
        take: 100,
        ...(lastId && { cursor: { id: lastId }, skip: 1 }),
        include: {
          customer: {
            select: {
              id: true,
              phone: true,
              sessionVersion: true,
              deletedAt: true,
            },
          },
          events: {
            where: { type: { in: [...EVENT_TYPES] }, createdAt: inWindow },
          },
          payments: { where: { deletedAt: null } },
        },
      });
      for (const booking of bookings) {
        const customerDevices =
          booking.customer.phone && !booking.customer.deletedAt
            ? customers.filter(
                (item) =>
                  item.userId === booking.customer.id &&
                  item.version === String(booking.customer.sessionVersion),
              )
            : [];
        const customerPath = `${portalBase}/my-bookings?alert=${booking.id}`;
        const staffPath = `/dashboard/bookings/${booking.id}`;

        const alert = async (
          devices: WebPushSubscription[],
          data: {
            key: string;
            title: string;
            body: string;
            path: string;
            occurred: Date;
            expires?: Date;
          },
        ) => {
          const expires =
            data.expires ?? new Date(data.occurred.getTime() + HOUR);
          await Promise.all(
            devices
              .filter((device) => device.enabledAt <= data.occurred)
              .map((device) =>
                this.push.send(
                  device,
                  data.key,
                  {
                    title: data.title,
                    body: data.body,
                    path: data.path,
                    tag: data.key,
                  },
                  expires,
                ),
              ),
          );
        };

        const cardCheckout =
          !booking.payAtVenue &&
          !booking.payments.some((payment) => isWalletMethod(payment.method));
        const newBookingEvent = cardCheckout ? 'confirmed' : 'created';
        for (const event of booking.events) {
          const occurred = event.createdAt;
          const customer = { key: event.id, occurred, path: customerPath };
          const team = { key: event.id, occurred, path: staffPath };
          if (
            event.type === newBookingEvent &&
            ['pending', 'confirmed'].includes(booking.status)
          ) {
            await alert(staffDevices, {
              ...team,
              title: 'New booking',
              body: 'A customer booked a slot. Open the dashboard for details.',
            });
          }
          if (
            event.type === 'confirmed' &&
            booking.confirmedAt &&
            ['confirmed', 'completed'].includes(booking.status)
          ) {
            await alert(customerDevices, {
              ...customer,
              key: `confirmation:${booking.id}`,
              title: 'Booking confirmed',
              body: 'Open TurfOps to see your booking details.',
            });
          }
          if (
            event.type === 'cancel_requested' &&
            booking.cancelRequestedAt &&
            booking.status === 'pending'
          ) {
            await alert(staffDevices, {
              ...team,
              title: 'Cancellation requested',
              body: 'A customer is waiting for the venue to review their request.',
            });
          }
          if (event.type === 'cancelled' && booking.status === 'cancelled') {
            const released = booking.cancelReason === BALANCE_EXPIRED_REASON;
            await alert(customerDevices, {
              ...customer,
              title: released ? 'Booking released' : 'Booking cancelled',
              body: released
                ? 'The payment deadline passed. Open TurfOps to see the booking status.'
                : 'Open TurfOps to see the cancellation details.',
            });
            if (
              booking.payments.some(
                (payment) =>
                  payment.status === 'refunded' &&
                  isWalletMethod(payment.method) &&
                  !payment.refundSentAt,
              )
            ) {
              await alert(staffDevices, {
                ...team,
                title: 'Refund to send',
                body: 'A wallet refund is waiting. Open the booking to record it after sending.',
              });
            }
          }
        }
        for (const payment of booking.payments) {
          if (
            payment.status === 'pending' &&
            isWalletMethod(payment.method) &&
            payment.createdAt > recent &&
            payment.createdAt <= now &&
            ['pending', 'confirmed'].includes(booking.status)
          ) {
            await alert(staffDevices, {
              key: `verify:${payment.id}`,
              occurred: payment.createdAt,
              path: staffPath,
              title: 'Wallet payment to verify',
              body: 'A customer submitted a wallet payment.',
            });
          }
          const sentAt =
            payment.method === 'card'
              ? payment.refundedAt
              : payment.refundSentAt;
          if (
            payment.status === 'refunded' &&
            sentAt &&
            sentAt > recent &&
            sentAt <= now
          ) {
            await alert(customerDevices, {
              key: `refund:${payment.id}`,
              occurred: sentAt,
              path: customerPath,
              title: 'Refund update',
              body: 'A refund was recorded. Open TurfOps to see its status.',
            });
          }
        }
        if (
          customerDevices.length &&
          reminderEligible(booking, now) &&
          booking.balanceDueAt
        ) {
          const deadline = booking.balanceDueAt;
          const latest = await this.db.booking.findFirst({
            where: { id: booking.id, deletedAt: null, balanceDueAt: deadline },
            include: { payments: { where: { deletedAt: null } } },
          });
          if (latest && reminderEligible(latest, new Date())) {
            await alert(customerDevices, {
              key: `balance:${booking.id}:${deadline.getTime()}`,
              occurred: now,
              expires: deadline,
              path: customerPath,
              title: 'Booking payment due soon',
              body: 'Open TurfOps to pay before the deadline and keep your slot.',
            });
          }
        }
      }
      lastId = bookings.at(-1)?.id;
      if (bookings.length < 100) break;
    }
  }
}
