import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { hashPassword } from '../src/auth/password.js';
import { OwnerAuthService } from '../src/owner/owner-auth.service.js';
import { WebPushService } from '../src/web-push/web-push.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { WebPushJobs } from '../src/web-push/web-push.jobs.js';
import { signInCustomer } from './sign-in-customer.js';

const { sendNotification } = vi.hoisted(() => {
  process.env.VAPID_SUBJECT = 'https://example.test/contact';
  process.env.VAPID_PUBLIC_KEY = 'A'.repeat(87);
  process.env.VAPID_PRIVATE_KEY = 'A'.repeat(43);
  return { sendNotification: vi.fn() };
});
vi.mock('web-push', () => ({ default: { sendNotification } }));
const push = '/api/v1/customer/push';
const staffPush = '/api/v1/admin/push';
const keys = { auth: 'A'.repeat(22), p256dh: 'A'.repeat(87) };
const endpoint = (path = 'wp') =>
  `https://fcm.googleapis.com/${path}/${randomUUID()}`;

describe('Direct Web Push', () => {
  let app: INestApplication;
  let db: PrismaService;
  let customerId: string;
  let otherId: string;
  let groundId: string;
  let bookingId: string;
  let walletId: string;
  let notificationEndpoint: string;
  let otherEndpoint: string;
  let staffEndpoint: string;
  let staffId: string;
  const phone = '+8801799010021';
  const otherPhone = '+8801799010022';
  const credentials = {
    email: 'web-push-test@example.test',
    password: 'local-test-password',
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = configureApp(moduleRef.createNestApplication());
    await app.init();
    db = app.get(PrismaService);
    const customer = await db.customer.create({
      data: { phone, name: 'Push Test Customer' },
    });
    customerId = customer.id;
    otherId = (
      await db.customer.create({
        data: { phone: otherPhone, name: 'Other Push Customer' },
      })
    ).id;
    staffId = (
      await db.user.create({
        data: {
          email: credentials.email,
          name: 'Push Staff',
          role: 'admin',
          passwordHash: await hashPassword(credentials.password),
        },
      })
    ).id;
    groundId = (
      await db.ground.create({
        data: {
          name: 'Web Push Test Ground',
          sport: 'football',
          hourlyPrice: 10000,
          openingHour: 8,
          closingHour: 22,
        },
      })
    ).id;
    const slot = await db.slot.create({
      data: {
        groundId,
        date: new Date('2034-06-15'),
        startHour: 15,
        price: 10000,
      },
    });
    const booking = await db.booking.create({
      data: {
        source: 'portal',
        bookingNumber: `WP-${randomUUID()}`,
        status: 'confirmed',
        confirmedAt: new Date(),
        groundId,
        customerId,
        slotId: slot.id,
        liveSlotId: slot.id,
        contactName: customer.name,
        contactPhone: phone,
        payAtVenue: true,
        amount: 10000,
        total: 10000,
        paymentStatus: 'partial',
        balanceDueAt: new Date(Date.now() + 30 * 60_000),
        payments: {
          create: [
            {
              method: 'bkash',
              status: 'succeeded',
              amount: 3000,
              currency: 'bdt',
            },
          ],
        },
      },
    });
    bookingId = booking.id;
    walletId = (
      await db.payment.create({
        data: {
          bookingId,
          method: 'bkash',
          status: 'pending',
          amount: 7000,
          currency: 'bdt',
        },
      })
    ).id;
  });

  afterAll(async () => {
    if (db) {
      await db.webPushSubscription.deleteMany({
        where: {
          userId: { in: [customerId, otherId, staffId].filter(Boolean) },
        },
      });
      if (bookingId) {
        await db.bookingEvent.deleteMany({ where: { bookingId } });
        await db.payment.deleteMany({ where: { bookingId } });
        await db.booking.delete({ where: { id: bookingId } });
      }
      if (groundId) {
        await db.slot.deleteMany({ where: { groundId } });
        await db.ground.delete({ where: { id: groundId } });
      }
      await db.customer.deleteMany({
        where: { id: { in: [customerId, otherId].filter(Boolean) } },
      });
      if (staffId) await db.user.delete({ where: { id: staffId } });
    }
    if (app) await app.close();
  });

  it('authenticates enrollment and booking links, suppresses review reminders, and deduplicates delivery', async () => {
    const server = app.getHttpServer();
    const jobs = app.get(WebPushJobs);
    const customer = await signInCustomer(app, phone);
    const other = await signInCustomer(app, otherPhone);
    const staff = request.agent(server);
    await staff.post('/api/v1/admin/auth/login').send(credentials).expect(200);
    notificationEndpoint = endpoint();
    otherEndpoint = endpoint('fcm/send');
    staffEndpoint = endpoint();

    await request(server).get(push).expect(401);
    await customer
      .get(push)
      .expect(200)
      .expect(({ body }) => expect(body.data.publicKey).toHaveLength(87));
    await customer
      .post(push)
      .send({
        action: 'enable',
        endpoint: 'https://fcm.googleapis.com.example.test/fcm/send/wrong',
        keys,
      })
      .expect(400);
    await customer
      .post(push)
      .send({ action: 'enable', endpoint: notificationEndpoint, keys })
      .expect(200);
    await other
      .post(push)
      .send({ action: 'enable', endpoint: otherEndpoint, keys })
      .expect(200);
    await staff
      .post(staffPush)
      .send({ action: 'enable', endpoint: staffEndpoint, keys })
      .expect(200);
    await other
      .post(push)
      .send({ action: 'status', endpoint: notificationEndpoint })
      .expect(200)
      .expect(({ body }) => expect(body.data.enabled).toBe(false));

    await customer
      .get(`${push}/booking/${bookingId}`)
      .expect(200)
      .expect(({ body }) =>
        expect(body.data.confirmationUrl).toContain(
          `/confirmation/${bookingId}?token=`,
        ),
      );
    await other.get(`${push}/booking/${bookingId}`).expect(404);

    await db.bookingEvent.createMany({
      data: [
        { bookingId, type: 'created' },
        { bookingId, type: 'confirmed' },
      ],
    });
    await db.payment.update({
      where: { id: walletId },
      data: { createdAt: new Date() },
    });
    sendNotification.mockResolvedValue({ statusCode: 201 });
    const messages = () =>
      sendNotification.mock.calls.map(([subscription, payload]) => ({
        endpoint: subscription.endpoint,
        ...JSON.parse(payload),
      }));
    await jobs.run();
    expect(
      messages()
        .map(({ title }) => title)
        .sort(),
    ).toEqual(['Booking confirmed', 'New booking', 'Wallet payment to verify']);
    expect(
      messages().find(({ title }) => title === 'Booking confirmed'),
    ).toMatchObject({
      endpoint: notificationEndpoint,
      path: `/my-bookings?alert=${bookingId}`,
    });
    expect(
      messages().find(({ title }) => title === 'Wallet payment to verify'),
    ).toMatchObject({
      endpoint: staffEndpoint,
      path: `/dashboard/bookings/${bookingId}`,
    });
    await jobs.run();
    expect(messages()).toHaveLength(3);

    await db.payment.update({
      where: { id: walletId },
      data: { status: 'failed' },
    });
    await jobs.run();
    expect(
      messages().filter(({ title }) => title === 'Booking payment due soon'),
    ).toHaveLength(1);
    await jobs.run();
    expect(messages()).toHaveLength(4);

    await db.booking.update({
      where: { id: bookingId },
      data: {
        status: 'cancelled',
        cancelReason: 'Balance payment deadline passed',
        liveSlotId: null,
        events: { create: { type: 'cancelled' } },
      },
    });
    sendNotification.mockRejectedValueOnce({ statusCode: 410 });
    await jobs.run();
    expect(messages().at(-1)).toMatchObject({
      endpoint: notificationEndpoint,
      title: 'Booking released',
    });
    expect(
      await db.webPushSubscription.findFirst({
        where: { endpoint: notificationEndpoint },
      }),
    ).toBeNull();

    await other
      .post(push)
      .send({ action: 'disable', endpoint: otherEndpoint })
      .expect(403)
      .expect(({ body }) =>
        expect(body.code).toBe('PUSH_CONTROLLED_BY_BROWSER'),
      );
    expect(
      await db.webPushSubscription.findFirst({
        where: { endpoint: otherEndpoint },
      }),
    ).not.toBeNull();
    await staff
      .post(staffPush)
      .send({ action: 'disable', endpoint: staffEndpoint })
      .expect(200);
  });
  it('binds an owner subscription to the authenticated turf and revokes its delivery after logout', async () => {
    const owner = await db.user.create({
      data: {
        email: 'web-push-owner@example.test',
        name: 'Push Owner',
        legacyStaffAccess: false,
        passwordHash: await hashPassword(credentials.password),
      },
    });
    const turf = await db.tenant.create({
      data: {
        name: 'Web Push Turf',
        slug: 'web-push-test-turf',
        status: 'active',
        setup: {
          create: {
            completedAt: new Date(),
            data: {
              venue: {
                name: 'Web Push Turf',
                tagline: '',
                phone: '+8801799010023',
                email: owner.email,
                supportEmail: null,
                address: 'Test venue address',
                openHours: '08:00–22:00',
                mapUrl: '',
                websiteUrl: '',
              },
            },
          },
        },
      },
    });
    try {
      await db.tenantMembership.create({
        data: { tenantId: turf.id, userId: owner.id, role: 'owner' },
      });
      const auth = app.get(OwnerAuthService);
      const { token } = await auth.issueVerified(owner);
      const ownerEndpoint = endpoint();
      await request(app.getHttpServer())
        .post('/api/v1/owner/admin/push')
        .set('Cookie', `owner_token=${token}`)
        .send({
          action: 'enable',
          endpoint: ownerEndpoint,
          keys,
          tenantId: 'untrusted',
        })
        .expect(200);
      const subscription = await db.webPushSubscription.findFirstOrThrow({
        where: { endpoint: ownerEndpoint },
      });
      expect(subscription).toMatchObject({
        tenantId: turf.id,
        userId: owner.id,
        audience: 'staff',
      });
      const delivery = app.get(WebPushService);
      expect(
        (await delivery.staffVersions(turf.id, [owner.id])).get(owner.id),
      ).toBe(subscription.version);
      expect((await delivery.staffVersions('', [owner.id])).has(owner.id)).toBe(
        false,
      );
      await auth.logout(token);
      expect(
        (await delivery.staffVersions(turf.id, [owner.id])).get(owner.id),
      ).not.toBe(subscription.version);
    } finally {
      await db.webPushSubscription.deleteMany({ where: { tenantId: turf.id } });
      await db.tenantMembership.deleteMany({ where: { tenantId: turf.id } });
      await db.tenantSetup.delete({ where: { tenantId: turf.id } });
      await db.tenant.delete({ where: { id: turf.id } });
      await db.user.delete({ where: { id: owner.id } });
    }
  });
});
