import { randomUUID } from 'node:crypto';
import request from 'supertest';
import {
  billingDate,
  billingPeriod,
  billingToday,
} from '../../src/platform/platform-billing-dates.js';
import { addDays } from '../../src/slots/venue-time.js';
import {
  activateOwner,
  platformPost,
  type GetOwnerState,
  type OwnerState,
} from './state.js';

const path = '/api/v1/owner/billing';

function receipt(
  s: OwnerState,
  invoiceId: string,
  receivedOn = billingDate(billingToday()),
) {
  return platformPost(s, `/invoices/${invoiceId}/record-payment`, {
    requestId: randomUUID(),
    method: 'bkash',
    reference: randomUUID(),
    receivedOn,
    confirmed: true,
  });
}

async function paidPlan(
  s: OwnerState,
  monthlyAmount: number,
  features: string[],
) {
  const code = 'owner-activation-e2e-' + randomUUID().slice(0, 8);
  const response = await platformPost(s, '/plans', {
    requestId: randomUUID(),
    name: code,
    code,
    monthlyAmount,
    yearlyAmount: monthlyAmount * 10,
    features,
  }).expect(201);
  return response.body.data as { id: string; name: string };
}

async function planChangeFixture(s: OwnerState, targetAmount: number) {
  const owner = await activateOwner(s);
  const current = await paidPlan(s, 300000, ['website']);
  const target = await paidPlan(s, targetAmount, ['reports']);
  const today = billingDate(billingToday());
  const startDate = addDays(today, -10);
  const sub = (
    await platformPost(s, `/tenants/${owner.turf.id}/subscription`, {
      requestId: randomUUID(),
      planId: current.id,
      interval: 'monthly',
      startDate,
      dueOn: startDate,
    }).expect(201)
  ).body.data as { id: string };
  const first = await s.db.platformInvoice.findFirstOrThrow({
    where: { subscriptionId: sub.id },
  });
  await receipt(s, first.id).expect(200);
  const client = request(s.app.getHttpServer());
  const post = (suffix: string, body: object) =>
    client
      .post(path + suffix)
      .set('Cookie', owner.cookie)
      .send(body);
  const read = () => client.get(path).set('Cookie', owner.cookie).expect(200);
  const session = () =>
    client
      .get('/api/v1/owner/admin/session')
      .set('Cookie', owner.cookie)
      .expect(200);
  const input = {
    subscriptionId: sub.id,
    planId: target.id,
    interval: 'monthly',
  };
  const quote = (await post('/plan-change/quote', input).expect(200)).body.data;
  const change = {
    ...input,
    requestId: randomUUID(),
    versionId: quote.versionId,
    price: quote.price,
    credit: quote.credit,
  };
  return {
    owner,
    today,
    current,
    target,
    sub,
    first,
    quote,
    change,
    post,
    read,
    session,
    client,
  };
}

export function ownerPlanChangeCases(state: GetOwnerState) {
  it('uses unused credit for an upgrade and activates on verified payment', async () => {
    const s = state();
    const f = await planChangeFixture(s, 600000);
    const days =
      (f.first.periodEnd.getTime() - f.first.periodStart.getTime()) /
      86_400_000;
    const credit = Math.floor((300000 * (days - 10)) / days);
    expect(f.quote).toMatchObject({
      credit,
      creditApplied: credit,
      amount: 600000 - credit,
      quotedOn: f.today,
    });
    await f.post('/plan-change', { ...f.change, credit: 0 }).expect(409);
    const other = await activateOwner(s);
    await f.client
      .post(path + '/plan-change/quote')
      .set('Cookie', other.cookie)
      .send({
        subscriptionId: f.sub.id,
        planId: f.target.id,
        interval: 'monthly',
      })
      .expect(409);
    const issues = await Promise.all([
      f.post('/plan-change', f.change).expect(200),
      f.post('/plan-change', f.change).expect(200),
    ]);
    const invoice = issues[0]!.body.data;
    expect(issues[1]!.body.data).toEqual(invoice);
    expect(invoice).toMatchObject({
      status: 'issued',
      creditApplied: credit,
      planChange: true,
    });
    expect((await f.read()).body.data.subscription.planId).toBe(f.current.id);
    expect((await f.session()).body.data.tenant.features).toEqual(['website']);
    await receipt(s, invoice.id, addDays(f.today, -1)).expect(409);
    await receipt(s, invoice.id).expect(200);
    const renewed = (await f.read()).body.data;
    expect(renewed.subscription).toMatchObject({
      planId: f.target.id,
      amount: 600000,
      status: 'active',
      startDate: f.today,
    });
    expect(renewed.subscription.paidThrough).toBe(
      billingDate(billingPeriod(new Date(f.today), 'monthly', 0).end),
    );
    expect((await f.session()).body.data.tenant.features).toEqual(['reports']);
    expect(renewed.renewal).toMatchObject({ amount: 600000, periodIndex: 1 });
    expect(
      (await f.post('/plan-change', f.change).expect(200)).body.data,
    ).toMatchObject({ id: invoice.id, status: 'paid' });
  });

  it('keeps excess credit and spends it on the next renewal without a cash receipt', async () => {
    const s = state();
    const f = await planChangeFixture(s, 50000);
    const result = (await f.post('/plan-change', f.change).expect(200)).body
      .data;
    expect(result).toMatchObject({
      status: 'paid',
      amount: 0,
      creditApplied: 50000,
    });
    expect(
      await s.db.platformReceipt.count({ where: { invoiceId: result.id } }),
    ).toBe(0);
    const billing = (await f.read()).body.data;
    expect(billing.subscription.creditBalance).toBe(f.quote.credit - 50000);
    expect(billing.renewal).toMatchObject({ amount: 0, creditApplied: 50000 });
    const renewed = (
      await f
        .post('/renewal-invoice', {
          subscriptionId: billing.subscription.id,
          periodIndex: billing.renewal.periodIndex,
        })
        .expect(200)
    ).body.data;
    expect(renewed).toMatchObject({
      status: 'paid',
      amount: 0,
      creditApplied: 50000,
    });
    expect((await f.read()).body.data.subscription.creditBalance).toBe(
      f.quote.credit - 100000,
    );
  });

  it('voids an unpaid switch without consuming credit or blocking the next renewal', async () => {
    const s = state();
    const f = await planChangeFixture(s, 600000);
    const invoice = (await f.post('/plan-change', f.change).expect(200)).body
      .data;
    expect((await f.read()).body.data.renewal).toBeNull();
    await platformPost(s, `/invoices/${invoice.id}/void-plan-change`, {
      requestId: randomUUID(),
    }).expect(200);
    const billing = (await f.read()).body.data;
    expect(billing.subscription.planId).toBe(f.current.id);
    expect(billing.renewal.periodIndex).toBe(1);
    await f
      .post('/renewal-invoice', { subscriptionId: f.sub.id, periodIndex: 1 })
      .expect(200);
  });
}
