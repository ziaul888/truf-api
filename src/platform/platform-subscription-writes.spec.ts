import { randomUUID } from 'node:crypto';
import type { PlatformTx } from './platform-command.js';
import { billingToday } from './platform-billing-dates.js';
import { settleSubscriptionInvoice } from './platform-billing-settlement.js';
import {
  cancelAgreement,
  resumeAgreement,
  isRenewableSubscription,
  isTrialRenewalSubscription,
  issueRenewal,
} from './platform-subscription-writes.js';

const DAY = 86_400_000;
const today = () => billingToday();
const daysFromToday = (days: number) =>
  new Date(today().getTime() + days * DAY);

function trialSub() {
  return {
    id: 'sub-trial',
    tenantId: 'turf-1',
    planVersionId: 'version-1',
    planName: 'Kickoff',
    interval: 'monthly' as const,
    currency: 'bdt',
    amount: 100000,
    creditBalance: 0,
    anchorDate: today(),
    paidThrough: null,
    trialEndsOn: daysFromToday(14),
    status: 'active' as const,
    cancelAtPeriodEnd: false,
  };
}

function paidSub() {
  return {
    ...trialSub(),
    id: 'sub-paid',
    trialEndsOn: null,
    paidThrough: daysFromToday(30),
  };
}

function mockTx() {
  return {
    platformSubscription: {
      findUnique: vi.fn(),
      findFirst: vi.fn().mockResolvedValue(null),
      update: vi.fn().mockResolvedValue({}),
    },
    platformInvoice: {
      findFirst: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  } as unknown as PlatformTx & {
    platformSubscription: {
      findUnique: ReturnType<typeof vi.fn>;
      findFirst: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
    };
    platformInvoice: {
      findFirst: ReturnType<typeof vi.fn>;
      create: ReturnType<typeof vi.fn>;
      updateMany: ReturnType<typeof vi.fn>;
    };
  };
}

describe('trial renewal and cancellation', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('treats a trialing subscription as renewable, a paid one too, and nothing else', () => {
    expect(isRenewableSubscription(trialSub())).toBe(true);
    expect(isTrialRenewalSubscription(trialSub())).toBe(true);
    expect(isRenewableSubscription(paidSub())).toBe(true);
    expect(isTrialRenewalSubscription(paidSub())).toBe(false);
    expect(
      isRenewableSubscription({ ...trialSub(), cancelAtPeriodEnd: true }),
    ).toBe(false);
    expect(isRenewableSubscription({ ...paidSub(), status: 'cancelled' })).toBe(
      false,
    );
    expect(
      isRenewableSubscription({
        ...trialSub(),
        trialEndsOn: null,
        paidThrough: null,
        status: 'pending',
      }),
    ).toBe(false);
  });

  it('issues a period-0 first invoice for a trialing subscription', async () => {
    const tx = mockTx();
    const sub = trialSub();
    tx.platformSubscription.findUnique.mockResolvedValue(sub);
    tx.platformInvoice.findFirst.mockResolvedValue(null);
    const invoice = {
      id: 'inv-0',
      subscriptionId: sub.id,
      tenantId: sub.tenantId,
      periodIndex: 0,
      periodStart: sub.anchorDate,
      periodEnd: daysFromToday(30),
      amount: sub.amount,
      status: 'issued',
    };
    tx.platformInvoice.create.mockResolvedValue(invoice);
    const result = await issueRenewal(tx, sub.id, {
      dueOn: today().toISOString().slice(0, 10),
    });
    expect(result).toMatchObject({
      targetId: 'inv-0',
      tenantId: sub.tenantId,
      details: { subscriptionId: sub.id, periodIndex: 0, amount: 100000 },
    });
    expect(tx.platformInvoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ periodIndex: 0 }),
      }),
    );
    expect(tx.platformSubscription.update).not.toHaveBeenCalled();
  });

  it('settles a zero-amount trial invoice and clears the trial so the subscription becomes renewable as paid', async () => {
    const tx = mockTx();
    const sub = trialSub();
    tx.platformSubscription.findUnique.mockResolvedValue(sub);
    tx.platformInvoice.findFirst.mockResolvedValue(null);
    tx.platformInvoice.create.mockResolvedValue({
      id: 'inv-0',
      subscriptionId: sub.id,
      tenantId: sub.tenantId,
      periodIndex: 0,
      periodStart: sub.anchorDate,
      periodEnd: daysFromToday(30),
      amount: 0,
      creditApplied: 0,
      changeVersionId: null,
      status: 'paid',
    });
    await issueRenewal(tx, sub.id, {
      dueOn: today().toISOString().slice(0, 10),
    });
    expect(tx.platformSubscription.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: sub.id },
        data: expect.objectContaining({
          status: 'active',
          trialEndsOn: null,
        }),
      }),
    );
  });

  it('still renews a paid subscription at the next period index', async () => {
    const tx = mockTx();
    const sub = paidSub();
    tx.platformSubscription.findUnique.mockResolvedValue(sub);
    tx.platformInvoice.findFirst.mockImplementation(
      (args: { where: { status: string } }) =>
        Promise.resolve(
          args.where.status === 'paid' ? { periodIndex: 0 } : null,
        ),
    );
    tx.platformInvoice.create.mockResolvedValue({
      id: 'inv-1',
      subscriptionId: sub.id,
      tenantId: sub.tenantId,
      periodIndex: 1,
      amount: sub.amount,
      status: 'issued',
    });
    const result = await issueRenewal(tx, sub.id, {
      dueOn: today().toISOString().slice(0, 10),
    });
    expect(result.details.periodIndex).toBe(1);
    expect(tx.platformInvoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ periodIndex: 1 }),
      }),
    );
  });

  it('refuses renewal for a subscription with no paid invoice and no trial', async () => {
    const tx = mockTx();
    const sub = {
      ...paidSub(),
      paidThrough: null,
      status: 'pending' as const,
    };
    tx.platformSubscription.findUnique.mockResolvedValue(sub);
    await expect(
      issueRenewal(tx, sub.id, {
        dueOn: today().toISOString().slice(0, 10),
      }),
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_NOT_RENEWABLE' });
    expect(tx.platformInvoice.create).not.toHaveBeenCalled();
  });

  it('keeps a trialing subscription active when cancelling, preserving the trial end', async () => {
    const tx = mockTx();
    const sub = trialSub();
    tx.platformSubscription.findUnique.mockResolvedValue(sub);
    const result = await cancelAgreement(tx, sub.id, {
      requestId: randomUUID(),
      reason: 'Owner requested cancellation',
    });
    expect(result.details).toMatchObject({ paidAccessPreserved: true });
    expect(tx.platformSubscription.update).toHaveBeenCalledWith({
      where: { id: sub.id },
      data: expect.objectContaining({
        status: 'active',
        cancelAtPeriodEnd: true,
        cancelReason: 'Owner requested cancellation',
      }),
    });
  });

  it('keeps a paid subscription active until paidThrough, then cancels an unpaid one immediately', async () => {
    const tx = mockTx();
    const paid = paidSub();
    tx.platformSubscription.findUnique.mockResolvedValue(paid);
    const kept = await cancelAgreement(tx, paid.id, {
      requestId: randomUUID(),
      reason: 'Owner requested cancellation',
    });
    expect(kept.details).toMatchObject({ paidAccessPreserved: true });
    expect(tx.platformSubscription.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'active' }),
      }),
    );

    const unpaid = { ...paid, id: 'sub-unpaid', paidThrough: null };
    tx.platformSubscription.findUnique.mockResolvedValue(unpaid);
    const ended = await cancelAgreement(tx, unpaid.id, {
      requestId: randomUUID(),
      reason: 'Owner requested cancellation',
    });
    expect(ended.details).toMatchObject({ paidAccessPreserved: false });
    expect(tx.platformSubscription.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'cancelled' }),
      }),
    );
  });

  it('rejects cancelling a subscription that is already cancelled', async () => {
    const tx = mockTx();
    tx.platformSubscription.findUnique.mockResolvedValue({
      ...trialSub(),
      cancelAtPeriodEnd: true,
    });
    await expect(
      cancelAgreement(tx, 'sub-trial', {
        requestId: randomUUID(),
        reason: 'Owner requested cancellation',
      }),
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_ALREADY_CANCELLED' });
  });

  it('clears trialEndsOn when settling a non-change invoice', async () => {
    const tx = mockTx();
    const periodEnd = daysFromToday(30);
    await settleSubscriptionInvoice(tx, {
      id: 'inv-0',
      subscriptionId: 'sub-trial',
      tenantId: 'turf-1',
      periodIndex: 0,
      periodEnd,
      creditApplied: 0,
      changeVersionId: null,
    } as never);
    expect(tx.platformSubscription.update).toHaveBeenCalledWith({
      where: { id: 'sub-trial' },
      data: {
        status: 'active',
        paidThrough: periodEnd,
        trialEndsOn: null,
        creditBalance: { decrement: 0 },
      },
    });
  });
});

describe('subscription resume', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  function cancelledTrialSub() {
    return {
      ...trialSub(),
      status: 'cancelled' as const,
      cancelAtPeriodEnd: true,
      cancelledAt: today(),
      cancelReason: 'Owner requested cancellation',
    };
  }

  function cancelledPaidSub() {
    return {
      ...paidSub(),
      status: 'cancelled' as const,
      cancelAtPeriodEnd: true,
      cancelledAt: today(),
      cancelReason: 'Owner requested cancellation',
    };
  }

  it('resumes a cancelled trial with days left, touching only status', async () => {
    const tx = mockTx();
    const sub = cancelledTrialSub();
    tx.platformSubscription.findUnique.mockResolvedValue(sub);
    const result = await resumeAgreement(tx, sub.id);
    expect(result).toMatchObject({
      targetId: sub.id,
      tenantId: sub.tenantId,
      details: { cancelAtPeriodEnd: true },
    });
    // Exactly { status: 'active' }: cancelAtPeriodEnd, cancelledAt,
    // cancelReason, trialEndsOn and paidThrough are all left as-is.
    expect(tx.platformSubscription.update).toHaveBeenCalledWith({
      where: { id: sub.id },
      data: { status: 'active' },
    });
    expect(tx.platformInvoice.updateMany).not.toHaveBeenCalled();
  });

  it('resumes a cancelled paid subscription with days left', async () => {
    const tx = mockTx();
    const sub = cancelledPaidSub();
    tx.platformSubscription.findUnique.mockResolvedValue(sub);
    await resumeAgreement(tx, sub.id);
    expect(tx.platformSubscription.update).toHaveBeenCalledWith({
      where: { id: sub.id },
      data: { status: 'active' },
    });
    expect(tx.platformInvoice.updateMany).not.toHaveBeenCalled();
  });

  it('rejects resuming a cancelled trial when the tenant already has a current subscription', async () => {
    const tx = mockTx();
    const sub = cancelledTrialSub();
    tx.platformSubscription.findUnique.mockResolvedValue(sub);
    // e.g. a fresh Pro agreement assigned after the legacy cancel: restoring
    // the old row would violate the one-current-agreement index, so the
    // resume must 409 instead of failing on the constraint.
    tx.platformSubscription.findFirst.mockResolvedValue({
      id: 'sub-pro',
      status: 'pending',
    });
    await expect(resumeAgreement(tx, sub.id)).rejects.toMatchObject({
      code: 'CURRENT_SUBSCRIPTION_EXISTS',
    });
    expect(tx.platformSubscription.update).not.toHaveBeenCalled();
  });

  it('rejects resuming a subscription that is already active', async () => {
    const tx = mockTx();
    tx.platformSubscription.findUnique.mockResolvedValue(trialSub());
    await expect(resumeAgreement(tx, 'sub-trial')).rejects.toMatchObject({
      code: 'SUBSCRIPTION_NOT_CANCELLED',
    });
    expect(tx.platformSubscription.update).not.toHaveBeenCalled();
  });

  it('rejects resuming an active subscription with cancelAtPeriodEnd (fixed-cancel state)', async () => {
    const tx = mockTx();
    tx.platformSubscription.findUnique.mockResolvedValue({
      ...trialSub(),
      cancelAtPeriodEnd: true,
    });
    await expect(resumeAgreement(tx, 'sub-trial')).rejects.toMatchObject({
      code: 'SUBSCRIPTION_NOT_CANCELLED',
    });
    expect(tx.platformSubscription.update).not.toHaveBeenCalled();
  });

  it('rejects resuming an expired cancelled trial', async () => {
    const tx = mockTx();
    tx.platformSubscription.findUnique.mockResolvedValue({
      ...cancelledTrialSub(),
      trialEndsOn: daysFromToday(-1),
    });
    await expect(resumeAgreement(tx, 'sub-trial')).rejects.toMatchObject({
      code: 'SUBSCRIPTION_EXPIRED',
    });
    expect(tx.platformSubscription.update).not.toHaveBeenCalled();
  });

  it('rejects resuming an expired cancelled paid subscription', async () => {
    const tx = mockTx();
    tx.platformSubscription.findUnique.mockResolvedValue({
      ...cancelledPaidSub(),
      paidThrough: daysFromToday(-5),
    });
    await expect(resumeAgreement(tx, 'sub-paid')).rejects.toMatchObject({
      code: 'SUBSCRIPTION_EXPIRED',
    });
    expect(tx.platformSubscription.update).not.toHaveBeenCalled();
  });

  it('rejects resuming a cancelled subscription with no remaining period', async () => {
    const tx = mockTx();
    tx.platformSubscription.findUnique.mockResolvedValue({
      ...cancelledPaidSub(),
      paidThrough: null,
      trialEndsOn: null,
    });
    await expect(resumeAgreement(tx, 'sub-paid')).rejects.toMatchObject({
      code: 'SUBSCRIPTION_EXPIRED',
    });
    expect(tx.platformSubscription.update).not.toHaveBeenCalled();
  });

  it('rejects a second resume once the subscription is active again', async () => {
    const tx = mockTx();
    const sub = cancelledTrialSub();
    tx.platformSubscription.findUnique.mockResolvedValue(sub);
    await resumeAgreement(tx, sub.id);
    expect(tx.platformSubscription.update).toHaveBeenCalledTimes(1);
    // The row now reads back as the fixed-cancel state: active, still
    // ending at the period end.
    tx.platformSubscription.findUnique.mockResolvedValue({
      ...sub,
      status: 'active' as const,
    });
    await expect(resumeAgreement(tx, sub.id)).rejects.toMatchObject({
      code: 'SUBSCRIPTION_NOT_CANCELLED',
    });
    expect(tx.platformSubscription.update).toHaveBeenCalledTimes(1);
  });

  it('rejects resuming a subscription that does not exist', async () => {
    const tx = mockTx();
    tx.platformSubscription.findUnique.mockResolvedValue(null);
    await expect(resumeAgreement(tx, 'sub-missing')).rejects.toMatchObject({
      code: 'SUBSCRIPTION_NOT_FOUND',
    });
  });
});
