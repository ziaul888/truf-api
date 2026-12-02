import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { OwnerBillingService } from '../../src/owner/owner-billing.service.js';
import {
  billingDate,
  billingPeriod,
  billingToday,
} from '../../src/platform/platform-billing-dates.js';
import {
  activateOwner,
  platformPost,
  type GetOwnerState,
  type OwnerState,
} from './state.js';

const billingPath = '/api/v1/owner/billing';
const renewalPath = billingPath + '/renewal-invoice';

async function assignPaidPlan(s: OwnerState, tenantId: string) {
  const today = billingDate(billingToday());
  const plan = (
    await platformPost(s, '/plans', {
      requestId: randomUUID(),
      name: 'Owner Renewal Plan',
      code: 'owner-activation-e2e-' + randomUUID().slice(0, 12),
      monthlyAmount: 125000,
      yearlyAmount: 1250000,
    }).expect(201)
  ).body.data;
  return (
    await platformPost(s, `/tenants/${tenantId}/subscription`, {
      requestId: randomUUID(),
      planId: plan.id,
      interval: 'monthly',
      startDate: today,
      dueOn: today,
    }).expect(201)
  ).body.data;
}

const verifyPayment = (s: OwnerState, invoiceId: string) =>
  platformPost(s, `/invoices/${invoiceId}/record-payment`, {
    requestId: randomUUID(),
    method: 'bkash',
    reference: randomUUID(),
    receivedOn: billingDate(billingToday()),
    confirmed: true,
  }).expect(200);

export function ownerBillingCases(state: GetOwnerState) {
  it('lets the owner issue one renewal per period and extends access after platform verification', async () => {
    const s = state();
    const owner = await activateOwner(s);
    const sub = await assignPaidPlan(s, owner.turf.id);
    const client = request(s.app.getHttpServer());
    const read = () =>
      client.get(billingPath).set('Cookie', owner.cookie).expect(200);
    const input = { subscriptionId: sub.id, periodIndex: 1 };
    const renew = () =>
      client.post(renewalPath).set('Cookie', owner.cookie).send(input);
    const pending = (await read()).body.data;
    expect(pending.renewal).toBeNull();
    await renew().expect(409);
    await verifyPayment(s, pending.invoices[0].id);
    const account = (await read()).body.data;
    const term = billingPeriod(new Date(sub.startDate), 'monthly', 1);
    expect(account.renewal).toEqual({
      ...input,
      periodStart: billingDate(term.start),
      periodEnd: billingDate(term.end),
      dueOn: billingDate(term.start),
      amount: 125000,
      currency: 'bdt',
    });
    const results = await Promise.all([
      renew().expect(200),
      renew().expect(200),
    ]);
    const invoice = results[0]!.body.data;
    expect(results[1]!.body.data).toEqual(invoice);
    expect(invoice).toMatchObject({
      subscriptionId: sub.id,
      amount: 125000,
      status: 'issued',
    });
    expect(invoice.periodEnd).toBe(account.renewal.periodEnd);
    const issued = (await read()).body.data;
    expect(issued.renewal).toBeNull();
    expect(issued.subscription.paidThrough).toBe(
      account.subscription.paidThrough,
    );
    await verifyPayment(s, invoice.id);
    const confirmed = (await read()).body.data;
    expect(confirmed.subscription.paidThrough).toBe(invoice.periodEnd);
    expect(confirmed.renewal.periodIndex).toBe(2);
    const retry = await renew().expect(200);
    expect(retry.body.data).toMatchObject({ id: invoice.id, status: 'paid' });
    expect(
      await s.db.platformInvoice.count({ where: { subscriptionId: sub.id } }),
    ).toBe(2);
    expect(
      await s.db.platformAuditEvent.count({
        where: {
          targetId: invoice.id,
          action: 'invoice_issued',
          actor: { email: owner.input.ownerEmail },
        },
      }),
    ).toBe(1);
  });

  it('rejects staff, unrelated subscriptions, future periods, and renewal after cancellation', async () => {
    const s = state();
    const owner = await activateOwner(s);
    const other = await activateOwner(s);
    const sub = await assignPaidPlan(s, owner.turf.id);
    const client = request(s.app.getHttpServer());
    const send = (cookie: string, body: object, origin?: string) =>
      client
        .post(renewalPath)
        .set('Cookie', cookie)
        .set('Origin', origin ?? 'http://localhost:3000')
        .send(body);
    const input = { subscriptionId: sub.id, periodIndex: 1 };
    await send(s.staffCookie, input).expect(401);
    await send(other.cookie, input).expect(409);
    await send(owner.cookie, { ...input, amount: 1 }).expect(400);
    await send(owner.cookie, input, 'https://wrong-origin.example').expect(403);
    const first = await s.db.platformInvoice.findFirstOrThrow({
      where: { subscriptionId: sub.id },
    });
    await verifyPayment(s, first.id);
    await send(owner.cookie, { ...input, periodIndex: 2 }).expect(409);
    await platformPost(s, `/subscriptions/${sub.id}/cancel`, {
      requestId: randomUUID(),
      reason: 'Owner requested cancellation',
    }).expect(200);
    await send(owner.cookie, input).expect(409);
  });

  it('scopes account billing to the owner despite forged tenant selectors', async () => {
    const s = state(),
      a = await activateOwner(s),
      b = await activateOwner(s),
      today = billingDate(billingToday());
    const plan = (
      await platformPost(s, '/plans', {
        requestId: randomUUID(),
        name: 'Owner Billing Plan',
        code: 'owner-activation-e2e-' + randomUUID().slice(0, 12),
        monthlyAmount: 100000,
        yearlyAmount: 1000000,
      }).expect(201)
    ).body.data;
    const subscriptions = [];
    for (const turf of [a.turf, b.turf])
      subscriptions.push(
        (
          await platformPost(s, `/tenants/${turf.id}/subscription`, {
            requestId: randomUUID(),
            planId: plan.id,
            interval: 'monthly',
            startDate: today,
            dueOn: today,
          }).expect(201)
        ).body.data,
      );
    const response = await request(s.app.getHttpServer())
      .get(`/api/v1/owner/billing?tenantId=${b.turf.id}&userId=${s.adminId}`)
      .set('Cookie', a.cookie)
      .set('X-Tenant-Id', b.turf.id)
      .expect(200);
    expect(response.body.data.subscription.id).toBe(subscriptions[0].id);
    expect(response.body.data.subscription.id).not.toBe(subscriptions[1].id);
    expect(response.body.data.invoices).toHaveLength(1);
    expect(JSON.stringify(response.body)).not.toMatch(
      /recordedBy|referenceNormalized|actorId/,
    );
    const foreign = await s.db.platformInvoice.findFirstOrThrow({
      where: { tenantId: b.turf.id },
    });
    expect(JSON.stringify(response.body)).not.toContain(foreign.id);
    expect(JSON.stringify(response.body)).not.toContain(foreign.number);
  });
  it('rechecks membership when the billing transaction starts after the guard', async () => {
    const s = state(),
      a = await activateOwner(s),
      service = s.app.get(OwnerBillingService),
      original = service.read.bind(service);
    const member = await s.db.tenantMembership.findFirstOrThrow({
      where: { tenantId: a.turf.id, role: 'owner' },
    });
    const spy = vi
      .spyOn(service, 'read')
      .mockImplementationOnce(async (session) => {
        await s.db.tenantMembership.update({
          where: { id: member.id },
          data: { isActive: false },
        });
        return original(session);
      });
    try {
      const response = await request(s.app.getHttpServer())
        .get('/api/v1/owner/billing')
        .set('Cookie', a.cookie)
        .expect(401);
      expect(response.body.data).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
}
