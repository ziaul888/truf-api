import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import webPush from 'web-push';
import { AppError } from '../common/app-error.js';
import { env } from '../config/env.js';
import {
  ABANDONED_CHECKOUT,
  bookingNotFound,
  confirmationUrl,
} from '../bookings/booking-rules.js';
import type { CustomerSession } from '../customer-auth/customer-auth.types.js';
import type {
  WebPushAudience,
  WebPushSubscription,
} from '../generated/prisma/client.js';
import {
  latestPlanFeatures,
  planFeaturesOf,
} from '../platform/platform-plan-features.js';
import { dashboardData } from '../prisma/dashboard-data-context.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { PushAction } from './web-push.schemas.js';

type Principal = {
  tenantId: string;
  audience: WebPushAudience;
  userId: string;
  version: string;
};

export type PushMessage = {
  title: string;
  body: string;
  path: string;
  tag: string;
};

const vapid =
  env.VAPID_SUBJECT && env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY
    ? {
        subject: env.VAPID_SUBJECT,
        publicKey: env.VAPID_PUBLIC_KEY,
        privateKey: env.VAPID_PRIVATE_KEY,
      }
    : null;
const RETRY_MS = 60_000;

@Injectable()
export class WebPushService {
  constructor(private readonly db: PrismaService) {}

  config() {
    return { publicKey: vapid?.publicKey ?? null };
  }

  async customerAction(session: CustomerSession, input: PushAction) {
    if (!session.customerId || !session.phone) throw unavailableAccount();
    const account = await this.db.customer.findFirst({
      where: { id: session.customerId, phone: session.phone, deletedAt: null },
      select: { id: true, sessionVersion: true },
    });
    if (!account) throw unavailableAccount();
    return this.apply(
      {
        tenantId: dashboardData.getStore()?.tenantId ?? '',
        audience: 'customer',
        userId: account.id,
        version: String(account.sessionVersion),
      },
      input,
    );
  }

  async staffAction(userId: string, tenantId: string, input: PushAction) {
    const version = (await this.staffVersions(tenantId, [userId])).get(userId);
    if (version === undefined) throw unavailableAccount();
    return this.apply({ tenantId, audience: 'staff', userId, version }, input);
  }

  async staffVersions(tenantId: string, userIds: string[]) {
    if (tenantId) {
      const members = await this.db.tenantMembership.findMany({
        where: {
          tenantId,
          userId: { in: userIds },
          isActive: true,
          user: { isActive: true, legacyStaffAccess: false },
          tenant: { status: { in: ['draft', 'active'] } },
        },
        select: {
          userId: true,
          role: true,
          tokenVersion: true,
          tenant: { select: { platformSubscriptions: latestPlanFeatures } },
          user: { select: { tokenVersion: true } },
        },
      });
      return new Map(
        members
          .filter(
            (member) =>
              member.role === 'owner' ||
              planFeaturesOf(member.tenant).includes('staff'),
          )
          .map((member) => [
            member.userId,
            `${member.user.tokenVersion}:${member.tokenVersion}`,
          ]),
      );
    }
    const users = await this.db.user.findMany({
      where: { id: { in: userIds }, isActive: true, legacyStaffAccess: true },
      select: { id: true, tokenVersion: true },
    });
    return new Map(users.map((user) => [user.id, String(user.tokenVersion)]));
  }

  async customerBookingLink(session: CustomerSession, id: string) {
    if (!session.customerId || !session.phone) throw bookingNotFound();
    const booking = await this.db.booking.findFirst({
      where: {
        id,
        deletedAt: null,
        customer: { id: session.customerId, phone: session.phone },
        NOT: ABANDONED_CHECKOUT,
      },
      select: { id: true },
    });
    if (!booking) throw bookingNotFound();
    return { confirmationUrl: confirmationUrl(booking.id) };
  }

  private async apply(principal: Principal, input: PushAction) {
    const { tenantId, audience, userId, version } = principal;
    const identity = { tenantId, audience, endpoint: input.endpoint };
    return dashboardData.exit(async () => {
      const subscriptions = this.db.webPushSubscription;
      if (input.action === 'status') {
        return {
          enabled: Boolean(
            vapid &&
            (await subscriptions.findFirst({
              where: { ...identity, userId, version },
              select: { id: true },
            })),
          ),
        };
      }
      if (input.action === 'disable') {
        if (audience === 'customer') {
          throw new AppError(
            'Manage booking alerts in your browser notification settings',
            403,
            'PUSH_CONTROLLED_BY_BROWSER',
          );
        }
        await subscriptions.deleteMany({
          where: { ...identity, userId, version },
        });
        return { enabled: false };
      }
      if (!vapid)
        throw new AppError(
          'Browser notifications are unavailable',
          503,
          'PUSH_UNAVAILABLE',
        );
      const details = { userId, version, ...input.keys };
      await subscriptions.upsert({
        where: { tenantId_audience_endpoint: identity },
        create: { ...identity, ...details },
        update: { ...details, enabledAt: new Date() },
      });
      return { enabled: true };
    });
  }

  async send(
    subscription: WebPushSubscription,
    eventKey: string,
    message: PushMessage,
    expiresAt: Date,
  ) {
    if (!vapid || expiresAt <= new Date()) return;
    const {
      id: subscriptionId,
      endpoint,
      auth,
      p256dh,
      enabledAt,
    } = subscription;
    await dashboardData.exit(async () => {
      if (
        !(await this.db.webPushSubscription.findFirst({
          where: {
            id: subscriptionId,
            enabledAt,
            userId: subscription.userId,
            version: subscription.version,
          },
          select: { id: true },
        }))
      )
        return;
      const now = new Date();
      const identity = { subscriptionId, eventKey };
      const deliveries = this.db.webPushDelivery;
      await deliveries.createMany({
        data: { ...identity, retryAt: now, expiresAt },
        skipDuplicates: true,
      });
      const claimed = await deliveries.updateMany({
        where: {
          ...identity,
          sentAt: null,
          expiresAt: { gt: now },
          retryAt: { lte: now },
        },
        data: { retryAt: new Date(now.getTime() + RETRY_MS) },
      });
      if (!claimed.count) return;
      try {
        await webPush.sendNotification(
          { endpoint, keys: { auth, p256dh } },
          JSON.stringify(message),
          {
            vapidDetails: vapid,
            TTL: Math.max(
              0,
              Math.floor((expiresAt.getTime() - Date.now()) / 1000),
            ),
            timeout: 5_000,
            topic: createHash('sha256')
              .update(eventKey)
              .digest('base64url')
              .slice(0, 32),
          },
        );
      } catch (error) {
        const code = (error as { statusCode?: number } | null)?.statusCode;
        if (code === 404 || code === 410) {
          await this.db.webPushSubscription.deleteMany({
            where: { id: subscriptionId, enabledAt },
          });
        }
        return;
      }
      await deliveries.updateMany({
        where: identity,
        data: { sentAt: new Date() },
      });
    });
  }
}

function unavailableAccount() {
  return new AppError(
    'Browser notifications are unavailable for this account',
    403,
    'PUSH_ACCOUNT_UNAVAILABLE',
  );
}
