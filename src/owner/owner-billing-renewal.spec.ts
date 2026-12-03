import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { Prisma } from '../generated/prisma/client.js';
import { billingDate, billingPeriod, billingToday } from '../platform/platform-billing-dates.js';
import {
  ownerRenewalQuote,
  renewOwnerSubscription,
} from './owner-billing-renewal.js';
import { OwnerRenewalSchema } from './owner-billing.schemas.js';
import { OwnerBillingController } from './owner-billing.controller.js';
import { OwnerBillingService } from './owner-billing.service.js';
import { OwnerGuard } from './owner.guard.js';
import { OwnerOriginGuard } from './owner-origin.guard.js';

const DAY = 86_400_000;
const today = () => billingToday();
const daysFromToday = (days: number) =>
  new Date(today().getTime() + days * DAY);

function trialSub() {
  return {
    id: 'sub-trial',
    interval: 'monthly' as const,
    amount: 100000,
    creditBalance: 0,
    currency: 'bdt',
    anchorDate: today(),
    paidThrough: null,
    trialEndsOn: daysFromToday(14),
    status: 'active' as const,
    cancelAtPeriodEnd: false,
  };
}

function paidSub() {
  const sub = trialSub();
  return {
    ...sub,
    id: 'sub-paid',
    paidThrough: billingPeriod(sub.anchorDate, 'monthly', 1).start,
    trialEndsOn: null,
  };
}

type TxMocks = {
  platformSubscription: { findUnique: ReturnType<typeof vi.fn> };
  platformInvoice: {
    findFirst: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
    findUniqueOrThrow: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
  platformAuditEvent: { create: ReturnType<typeof vi.fn> };
};

function mockTx(): Prisma.TransactionClient & TxMocks {
  return {
    platformSubscription: {
      findUnique: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
    },
    platformInvoice: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    platformAuditEvent: { create: vi.fn().mockResolvedValue({}) },
  } as unknown as Prisma.TransactionClient & TxMocks;
}

describe('owner trial renewal', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('accepts periodIndex 0 in the owner renewal request', () => {
    expect(
      OwnerRenewalSchema.safeParse({
        subscriptionId: randomUUID(),
        periodIndex: 0,
      }).success,
    ).toBe(true);
    expect(
      OwnerRenewalSchema.safeParse({
        subscriptionId: randomUUID(),
        periodIndex: -1,
      }).success,
    ).toBe(false);
  });

  it('quotes period 0 for a trialing subscription with no invoice yet', async () => {
    const tx = mockTx();
    const sub = trialSub();
    tx.platformInvoice.findFirst.mockResolvedValue(null);
    const quote = await ownerRenewalQuote(tx, sub);
    const period = billingPeriod(sub.anchorDate, 'monthly', 0);
    expect(quote).toEqual({
      subscriptionId: sub.id,
      periodIndex: 0,
      periodStart: billingDate(period.start),
      periodEnd: billingDate(period.end),
      dueOn: billingDate(today()),
      amount: 100000,
      currency: 'bdt',
    });
  });

  it('quotes nothing for a trial while its period-0 invoice is still open', async () => {
    const tx = mockTx();
    tx.platformInvoice.findFirst.mockResolvedValue({
      status: 'issued',
      periodIndex: 0,
    });
    expect(await ownerRenewalQuote(tx, trialSub())).toBeNull();
  });

  it('quotes nothing for a cancelled trial', async () => {
    const tx = mockTx();
    tx.platformInvoice.findFirst.mockResolvedValue(null);
    expect(
      await ownerRenewalQuote(tx, {
        ...trialSub(),
        cancelAtPeriodEnd: true,
      }),
    ).toBeNull();
  });

  it('still quotes the next period for a paid subscription', async () => {
    const tx = mockTx();
    const sub = paidSub();
    tx.platformInvoice.findFirst.mockResolvedValue({
      status: 'paid',
      periodIndex: 0,
    });
    const quote = await ownerRenewalQuote(tx, sub);
    const period = billingPeriod(sub.anchorDate, 'monthly', 1);
    expect(quote).toMatchObject({
      subscriptionId: sub.id,
      periodIndex: 1,
      periodStart: billingDate(period.start),
      amount: 100000,
    });
  });

  it('issues the period-0 first invoice when a trial owner renews', async () => {
    const tx = mockTx();
    const sub = trialSub();
    tx.platformSubscription.findUnique.mockResolvedValue(sub);
    tx.platformInvoice.findFirst.mockResolvedValue(null);
    tx.platformInvoice.findUnique.mockResolvedValue(null);
    const invoice = {
      id: 'inv-0',
      subscriptionId: sub.id,
      periodIndex: 0,
      periodStart: sub.anchorDate,
      periodEnd: daysFromToday(30),
      amount: sub.amount,
      status: 'issued',
    };
    tx.platformInvoice.create.mockResolvedValue(invoice);
    tx.platformInvoice.findUniqueOrThrow.mockResolvedValue(invoice);
    const result = await renewOwnerSubscription(tx, sub, 'actor-1', {
      subscriptionId: sub.id,
      periodIndex: 0,
    });
    expect(result).toMatchObject({ id: 'inv-0', periodIndex: 0 });
    expect(tx.platformInvoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ periodIndex: 0 }),
      }),
    );
    expect(tx.platformAuditEvent.create).toHaveBeenCalledTimes(1);
  });

  it('replays an already-issued period-0 invoice instead of creating another', async () => {
    const tx = mockTx();
    const sub = trialSub();
    const invoice = {
      id: 'inv-0',
      subscriptionId: sub.id,
      periodIndex: 0,
      status: 'issued',
    };
    tx.platformInvoice.findUnique.mockResolvedValue(invoice);
    const result = await renewOwnerSubscription(tx, sub, 'actor-1', {
      subscriptionId: sub.id,
      periodIndex: 0,
    });
    expect(result).toBe(invoice);
    expect(tx.platformInvoice.create).not.toHaveBeenCalled();
    expect(tx.platformAuditEvent.create).not.toHaveBeenCalled();
  });

  it('rejects a trial renewal that asks for the wrong period', async () => {
    const tx = mockTx();
    tx.platformInvoice.findUnique.mockResolvedValue(null);
    tx.platformInvoice.findFirst.mockResolvedValue(null);
    await expect(
      renewOwnerSubscription(tx, trialSub(), 'actor-1', {
        subscriptionId: 'sub-trial',
        periodIndex: 1,
      }),
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_NOT_RENEWABLE' });
    expect(tx.platformInvoice.create).not.toHaveBeenCalled();
  });
});

describe('owner renewal endpoint', () => {
  // Exercises the real HTTP path — guards overridden, billing service
  // mocked — so the Zod pipe on POST /owner/billing/renewal-invoice is
  // the one under test: a trial renewal must reach the service with
  // periodIndex 0 instead of failing validation.
  let app: INestApplication;
  const renew = vi.fn();
  // The controller reads owner.session, so the stub guard must set req.owner
  // the way the real OwnerGuard does.
  const fakeOwner = { session: 'test-owner-session' };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [OwnerBillingController],
      providers: [{ provide: OwnerBillingService, useValue: { renew } }],
    })
      .overrideGuard(OwnerGuard)
      .useValue({
        canActivate: (ctx: {
          switchToHttp: () => { getRequest: () => Record<string, unknown> };
        }) => {
          ctx.switchToHttp().getRequest().owner = fakeOwner;
          return true;
        },
      })
      .overrideGuard(OwnerOriginGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    vi.resetAllMocks();
    renew.mockResolvedValue({ id: 'inv-0', periodIndex: 0, status: 'issued' });
  });

  const postRenewal = (body: object) =>
    request(app.getHttpServer())
      .post('/owner/billing/renewal-invoice')
      .send(body);

  it('passes periodIndex 0 through to the billing service for a trial subscription', async () => {
    const subscriptionId = randomUUID();
    const response = await postRenewal({ subscriptionId, periodIndex: 0 });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ id: 'inv-0', periodIndex: 0 });
    expect(renew).toHaveBeenCalledTimes(1);
    expect(renew).toHaveBeenCalledWith('test-owner-session', {
      subscriptionId,
      periodIndex: 0,
    });
  });

  it('still accepts periodIndex 1 for a paid renewal', async () => {
    renew.mockResolvedValue({ id: 'inv-1', periodIndex: 1, status: 'issued' });
    const response = await postRenewal({
      subscriptionId: randomUUID(),
      periodIndex: 1,
    });
    expect(response.status).toBe(200);
    expect(renew).toHaveBeenCalledWith('test-owner-session', {
      subscriptionId: expect.any(String),
      periodIndex: 1,
    });
  });

  it('rejects a negative periodIndex before the billing service runs', async () => {
    const response = await postRenewal({
      subscriptionId: randomUUID(),
      periodIndex: -1,
    });
    expect(response.status).toBe(400);
    expect(renew).not.toHaveBeenCalled();
  });
});
